/**
 * 房主端對一位收看者的原片直送協定（附錄 B §4、F §2、H；docs/specs/passthrough.md §5）。
 *
 * 握手：`hello` → `probe` → `probeResult` → 路徑確認為直連 → `config`＋`segtable` → `ready` →
 * `position`＋`seg` 公布 → 收看端 `req` → 送出。任一步逾期、協定錯誤、`pt-ctl` 斷線或 5 秒沒有
 * `status`／`ping`、經 TURN，都改第三層：清掉媒體暫停旗標（RTP 恢復）並送 `config { tier: 'live' }`。
 * T-142 只有第一層與第三層（第二層在 T-144）。
 */
import { ptLog } from "../protocol/debug";
import type { HostPeerLink, RtcDataChannel } from "../../transport";
import {
  localChunkLimit,
  negotiatedChunk,
  PASSTHROUGH_VERSION,
  PIECE_BYTES,
  pieceCount,
} from "../protocol/constants";
import {
  parseMessage,
  REPLACEABLE,
  viewerMessageSchema,
  type HostMessage,
  type StateMessage,
  type ViewerMessage,
} from "../protocol/messages";
import { entryAfter, entryAtOrBefore } from "../segment/segtable";
import { estimateEntry } from "../sync/entry-select";
import { ROOM_WAIT } from "../sync/room-wait";
import { DataSender, type SenderClock } from "./sender";
import type { PeerStore } from "./segment-store";
import type { SourceModel } from "./source-model";

export const HOST_TIMEOUTS = {
  hello: 5_000,
  probe: 3_000,
  path: 5_000,
  ready: 5_000,
  silence: 5_000,
  position: 10_000,
} as const;

export interface PeerSource {
  config: number;
  model: SourceModel;
  store: PeerStore;
  /** 第二層（只轉碼畫面）時為 `transcode`，影像 MIME 改用轉碼輸出的（ADR 0007 D6）。 */
  tier?: "passthrough" | "transcode";
  videoMime?: string;
}

export interface PeerEnv {
  clock: SenderClock;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  /** 房主時鐘（毫秒，`performance.timeOrigin + performance.now()`）。 */
  hostClock(): number;
  /** 目前的 `state`（給新 epoch 選入口與定位用）。 */
  state(): StateMessage | null;
  onTier(
    memberId: string,
    tier: "passthrough" | "transcode" | "live",
    reason?: string,
  ): void;
  /** 收看端解不了目前的來源時，換下一個（例如原片 → 第二層）；沒有就 null（第三層）。 */
  nextSource?(session: HostPeerSession, current: PeerSource): PeerSource | null;
  /**
   * 房間預算（附錄 C §5）：這位收看者此刻的配速（bit/s）；`null` = 放不下原片，改第三層。
   * 省略時用預設配速（單元測試）。
   */
  budget?(session: HostPeerSession, catchingUp: boolean): number | null;
  /** 這位收看者的層級、能力或對齊狀態改變了，請重新分配（附錄 C §5「加入、離開……時重算」）。 */
  onChange?(): void;
  /** 合格的 `status`（全房等待，附錄 I）。 */
  onStatus?(
    session: HostPeerSession,
    status: Extract<ViewerMessage, { type: "status" }>,
  ): void;
  /** 這位收看者開了新 epoch（收到 ready 或送出 reposition，附錄 F §2）。 */
  onNewEpoch?(session: HostPeerSession, epoch: number): void;
}

type Phase =
  "hello" | "probe" | "path" | "ready" | "serving" | "live" | "closed";

const SEG_PAGE = 300;

export class HostPeerSession {
  private phase: Phase = "hello";
  private source: PeerSource | null | undefined;
  private chunk = 0;
  private timer: unknown = null;
  private silenceTimer: unknown = null;
  private sender: DataSender | null = null;
  private data: RtcDataChannel | null = null;
  private epoch = -1;
  private position: Extract<HostMessage, { type: "position" }> | null = null;
  private announced = new Set<number>();
  private pending = new Map<string, HostMessage>();
  private maxReqId = -1;
  private aligned = false;
  private quotas = 0;
  private readonly unsubscribePath: () => void;

  constructor(
    readonly link: HostPeerLink,
    private readonly env: PeerEnv,
  ) {
    const control = link.control;
    control.onmessage = (event) => this.onMessage(event.data);
    control.onclose = () => this.fallback("ctl-closed");
    control.onopen = () => {
      ptLog("host ctl open");
      this.arm(HOST_TIMEOUTS.hello, "hello");
    };
    control.onbufferedamountlow = () => this.flush();
    control.bufferedAmountLowThreshold = 16 * 1024;
    if (control.readyState === "open") this.arm(HOST_TIMEOUTS.hello, "hello");
    this.unsubscribePath = link.onPathChange(() => this.onPath());
    link.closed.addEventListener("abort", () => this.close(), { once: true });
  }

  get tier(): "passthrough" | "transcode" | "live" | "pending" {
    if (this.phase === "live") return "live";
    if (this.phase !== "serving") return "pending";
    return this.source?.tier ?? "passthrough";
  }

  /** 收看端回報能解 H.264（`hello.caps.h264`），第二層的前提。 */
  h264 = false;

  get currentSource(): PeerSource | null | undefined {
    return this.source;
  }

  /** 換片或開始原片直送：新的 config 從 `probe` 重新開始。null = 不送原片。 */
  setSource(source: PeerSource | null) {
    this.source = source;
    if (
      this.phase === "closed" ||
      this.phase === "live" ||
      this.phase === "hello"
    )
      return;
    this.sender?.cancelWhere(() => true);
    this.epoch = -1;
    this.position = null;
    this.announced.clear();
    this.aligned = false;
    if (!source) {
      this.fallback("no-source");
      return;
    }
    this.probe();
  }

  sendState(state: StateMessage) {
    const config = this.source?.config;
    if (
      config !== undefined &&
      (this.phase === "serving" || this.phase === "ready")
    )
      this.send({ ...state, config });
  }

  close() {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.env.clearTimeout(this.timer);
    this.env.clearTimeout(this.silenceTimer);
    this.unsubscribePath();
    this.sender?.stop();
  }

  // ── 控制頻道 ───────────────────────────────────────────

  private send(message: HostMessage) {
    const control = this.link.control;
    if (control.readyState !== "open") return;
    if (REPLACEABLE.has(message.type) && control.bufferedAmount > 16 * 1024) {
      this.pending.set(message.type, message);
      return;
    }
    control.send(JSON.stringify(message));
  }

  private flush() {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const message of pending) this.send(message);
  }

  private arm(ms: number, reason: string) {
    this.env.clearTimeout(this.timer);
    this.timer = this.env.setTimeout(
      () => this.fallback(`timeout-${reason}`),
      ms,
    );
  }

  private disarm() {
    this.env.clearTimeout(this.timer);
    this.timer = null;
  }

  private heard() {
    this.env.clearTimeout(this.silenceTimer);
    if (this.link.mediaPaused)
      this.silenceTimer = this.env.setTimeout(
        () => this.fallback("silent"),
        HOST_TIMEOUTS.silence,
      );
  }

  private onMessage(raw: unknown) {
    if (this.phase === "closed") return;
    const message = parseMessage(viewerMessageSchema, raw);
    if (!message) return this.fallback("protocol");
    if (message.type === "ping") {
      this.heard();
      return this.send({
        type: "pong",
        t0: message.t0,
        t1: this.env.hostClock(),
      });
    }
    if (this.phase === "live") return;
    this.handle(message);
  }

  private handle(m: ViewerMessage) {
    if (m.type !== "status") ptLog("host recv", m.type, this.phase);
    switch (m.type) {
      case "hello":
        if (this.phase !== "hello") return this.fallback("protocol");
        if (m.version !== PASSTHROUGH_VERSION || m.caps.mse === "none")
          return this.fallback("caps");
        this.chunk = negotiatedChunk(
          localChunkLimit(this.link.sctpMaxMessageSize),
          m.chunk,
        );
        if (this.chunk <= 64) return this.fallback("chunk");
        this.h264 = m.caps.h264;
        if (this.source === null) return this.fallback("no-source");
        if (this.source === undefined) {
          this.disarm();
          this.phase = "probe";
          return;
        }
        return this.probe();
      case "probeResult":
        if (this.phase !== "probe" || m.config !== this.source?.config) return;
        if (!m.video || (this.source.model.audio && !m.audio)) {
          const next = this.env.nextSource?.(this, this.source);
          if (!next) return this.fallback("codec");
          this.source = next;
          return this.probe();
        }
        this.phase = "path";
        return this.checkPath();
      case "ready":
        return this.onReady(m.config, m.epoch);
      case "req":
        return this.onReq(m);
      case "cancel":
        this.sender?.cancel(m.reqId);
        return;
      case "status":
        this.heard();
        if (m.config !== this.source?.config || m.epoch !== this.epoch) return;
        if (m.receivedBytes < m.appendedBytes) return this.fallback("protocol");
        if (m.aligned && !this.aligned) {
          this.aligned = true;
          this.everAligned = true;
          this.disarm();
          this.env.onChange?.();
          this.applyBudget();
        }
        if (m.state === "stuck")
          this.send({ type: "reposition", config: m.config });
        this.awaitingClick = m.state === "awaitingClick";
        this.env.onStatus?.(this, m);
        // 定位期限不計房主暫停與「點擊開始觀看」的時間（附錄 C §3）：這段期間每則 status 重新起算。
        if (
          !this.aligned &&
          (m.state === "awaitingClick" || !this.env.state()?.playing)
        )
          this.arm(HOST_TIMEOUTS.position, "position");
        this.announce(m.presentedTime);
        return;
      case "quota":
        if (++this.quotas >= 3) return this.fallback("quota");
        return;
      case "fail":
        return this.fallback(`fail-${m.reason}`);
      case "dataReady":
      case "streaming":
        this.heard();
        return;
      default:
        return;
    }
  }

  private probe() {
    const source = this.source!;
    this.phase = "probe";
    this.send({
      type: "probe",
      config: source.config,
      video: source.videoMime ?? source.model.video.mime,
      ...(source.model.audio ? { audio: source.model.audio.mime } : {}),
    });
    this.arm(HOST_TIMEOUTS.probe, "probe");
  }

  // ── 原片閘門（附錄 H）──────────────────────────────────

  private checkPath() {
    const path = this.link.path();
    if (path === "relay") return this.fallback("relay");
    if (path === "direct") {
      this.capable = true;
      if (this.rate(true) === null) return this.fallback("budget");
      return void this.sendConfig();
    }
    this.arm(HOST_TIMEOUTS.path, "path");
  }

  private onPath() {
    if (this.phase === "path") return this.checkPath();
    if (this.phase !== "ready" && this.phase !== "serving") return;
    const path = this.link.path();
    this.sender?.setGate(path === "direct");
    if (path === "relay") this.fallback("relay");
  }

  private async sendConfig() {
    const source = this.source!;
    const { model, store } = source;
    const init = await Promise.all(store.tracks().map((t) => store.init(t)));
    if (this.source !== source || this.phase !== "path") return;
    const tracks = store.tracks();
    const conf = (t: 0 | 1, mime: string) => {
      const packaged = init[tracks.indexOf(t)]!;
      return {
        mime,
        init: { size: packaged.bytes.byteLength, pieces: packaged.pieces },
      };
    };
    const { interval } = model.timeline;
    this.send({
      type: "config",
      config: source.config,
      tier: source.tier ?? "passthrough",
      chunk: this.chunk,
      video: conf(0, source.videoMime ?? model.video.mime),
      ...(model.audio ? { audio: conf(1, model.audio.mime) } : {}),
      offset: model.timeline.offset,
      start: interval.start,
      end: interval.end,
      ...(interval.audioStart !== undefined
        ? { audioStart: interval.audioStart, audioEnd: interval.audioEnd }
        : {}),
      bitrate: model.bitrate,
      frame: model.video.frameSeconds,
      lastFrame: model.video.lastFrameSeconds,
      segments: model.plan.rows.length,
    });
    const rows = model.plan.rows;
    for (
      let first = 0, page = 0;
      first < rows.length;
      first += SEG_PAGE, page++
    ) {
      const segs = rows.slice(first, first + SEG_PAGE);
      this.send({
        type: "segtable",
        config: source.config,
        page,
        first,
        segs,
        last: first + SEG_PAGE >= rows.length,
      });
    }
    this.phase = "ready";
    this.arm(HOST_TIMEOUTS.ready, "ready");
  }

  // ── 定位與送出 ─────────────────────────────────────────

  /** 預算分配的輸入：能解原片且路徑直連（第一層候選）、還在追趕（尚未對齊）。 */
  capable = false;
  /** 這次直播已對齊過一次（附錄 I §2 的參與者條件）。 */
  private everAligned = false;
  /** 最近一則 status 是「點擊開始觀看」。 */
  private awaitingClick = false;

  get waitParticipant(): boolean {
    return this.phase === "serving" && this.everAligned && !this.awaitingClick;
  }
  get catchingUp() {
    return !this.aligned;
  }

  private rate(catchingUp: boolean): number | null {
    if (this.env.budget) return this.env.budget(this, catchingUp);
    const b = this.source?.model.bitrate ?? 8_000_000;
    return Math.max(8_000_000, (catchingUp ? 6 : 1.5) * b);
  }

  /** 房間重新分配後由引擎呼叫：更新配速，放不下就改第三層。 */
  applyBudget() {
    if (this.phase !== "serving" && this.phase !== "ready") return;
    const rate = this.rate(this.catchingUp);
    if (rate === null) return this.fallback("budget");
    if (this.sender) this.sender.rateBps = rate;
  }

  private onReady(config: number, epoch: number) {
    const source = this.source;
    if (!source || config !== source.config) return;
    if (this.phase !== "ready" && this.phase !== "serving") return;
    if (epoch < this.epoch) return;
    if (this.position?.config === config && this.position.epoch === epoch)
      return this.send(this.position);
    this.env.onNewEpoch?.(this, epoch);
    const state = this.env.state();
    const waitExempt = state?.waitingFor.includes(this.link.memberId) ?? false;
    const rows = source.model.plan.rows;
    const t = state
      ? state.mediaTime +
        (state.playing
          ? ((this.env.hostClock() - state.hostClock) / 1000) * state.rate
          : 0)
      : rows[0]![0];
    const rho = state?.playing ? state.rate : 0;
    const kpIndex = entryAtOrBefore(rows, t) ?? 0;
    const knIndex = entryAfter(rows, t);
    const budgeted = this.rate(true);
    if (budgeted === null) return this.fallback("budget");
    const r = budgeted;
    const end = source.model.timeline.interval.end;
    const estimate = estimateEntry({
      t,
      rho,
      b: source.model.bitrate,
      r,
      end,
      kp: rows[kpIndex]![0],
      kn: knIndex === null ? null : rows[knIndex]![0],
      waitExempt,
    });
    if (estimate.entry === null) return this.fallback("entry");
    const entry = estimate.entry === rows[kpIndex]![0] ? kpIndex : knIndex!;
    const until = waitExempt
      ? Math.min(t + ROOM_WAIT.bufferSeconds, end)
      : t + rho * estimate.seconds + Math.min(1, Math.max(0, end - t));
    this.epoch = epoch;
    this.aligned = false;
    if (!this.data || this.data.readyState === "closed") {
      this.data = this.link.openData();
      this.sender?.stop();
      this.sender = new DataSender(this.data, this.chunk, this.env.clock);
    }
    this.sender!.cancelWhere(() => true);
    this.sender!.rateBps = r;
    this.sender!.setGate(this.link.path() === "direct");
    this.position = {
      type: "position",
      config,
      epoch,
      entry,
      until,
      rateHint: Math.round(r),
    };
    this.send(this.position);
    this.announceFrom(entry, until);
    this.arm(HOST_TIMEOUTS.position, "position");
    if (this.phase === "ready") {
      this.phase = "serving";
      void this.link.setMediaPaused(true).catch(() => this.fallback("pause"));
      this.env.onTier(this.link.memberId, source.tier ?? "passthrough");
    }
    this.heard();
  }

  private announceFrom(entry: number, until: number) {
    const rows = this.source!.model.plan.rows;
    let k = entry;
    while (k < rows.length && (k === entry || rows[k]![0] < until + 4))
      this.announceIndex(k++);
  }

  /** 公布到「畫面時間 + LEAD_S + 4 秒」為止的片段（收看端要知道大小與雜湊才能要）。 */
  private announce(presented: number) {
    const source = this.source;
    if (!source || this.epoch < 0) return;
    const rows = source.model.plan.rows;
    const lead = Math.min(
      20,
      (80 * 1024 * 1024 * 8) / Math.max(1, source.model.bitrate),
    );
    for (
      let k = 0;
      k < rows.length && rows[k]![0] < presented + lead + 4;
      k++
    ) {
      if (rows[k]![1] < presented - 10) continue;
      this.announceIndex(k);
    }
  }

  private announceIndex(index: number) {
    if (this.announced.has(index)) return;
    this.announced.add(index);
    const source = this.source!;
    const store = source.store;
    void Promise.all(
      store
        .tracks()
        .filter((t) => store.size(t, index) > 0)
        .map(async (t) => ({
          track: t,
          size: store.size(t, index),
          pieces: (await store.segment(t, index)).pieces,
        })),
    ).then(
      (tracks) => {
        if (this.source === source)
          this.send({ type: "seg", config: source.config, index, tracks });
      },
      () => this.announced.delete(index),
    );
  }

  private onReq(m: Extract<ViewerMessage, { type: "req" }>) {
    const source = this.source;
    if (m.reqId <= this.maxReqId) return this.fallback("protocol");
    this.maxReqId = m.reqId;
    if (!source || !this.sender || m.config !== source.config)
      return this.send({ type: "nack", reqId: m.reqId });
    if (m.epoch !== this.epoch) return;
    if (this.link.path() !== "direct")
      return this.send({ type: "nack", reqId: m.reqId });
    const { store, model } = source;
    const tracks = store.tracks();
    if (!tracks.includes(m.track)) return this.fallback("protocol");
    const size = m.index === null ? null : store.size(m.track, m.index);
    if (m.index !== null && (m.index >= model.plan.rows.length || !size))
      return this.fallback("protocol");
    const load =
      m.index === null
        ? () => store.init(m.track)
        : () => store.segment(m.track, m.index!);
    const total = size === null ? 4 : pieceCount(size);
    if (m.pieces[0] >= m.pieces[1] || m.pieces[1] > total)
      return this.fallback("protocol");
    const queued = this.sender.queuedBytes(
      (r) => (r.pieces[1] - r.pieces[0]) * PIECE_BYTES,
    );
    if (
      queued + (m.pieces[1] - m.pieces[0]) * PIECE_BYTES >
      16 * 1024 * 1024 + PIECE_BYTES
    )
      return this.fallback("protocol");
    this.sender.enqueue({
      reqId: m.reqId,
      config: m.config,
      track: m.track,
      index: m.index,
      pieces: m.pieces,
      start: m.index === null ? -Infinity : model.plan.rows[m.index]![0],
      load,
    });
  }

  /** 改第三層：RTP 恢復、通知收看端用 srcObject（附錄 F §2、B §7）。 */
  fallback(reason: string) {
    if (this.phase === "live" || this.phase === "closed") return;
    ptLog("host fallback", reason, this.phase);
    this.phase = "live";
    this.disarm();
    this.env.clearTimeout(this.silenceTimer);
    this.sender?.stop();
    void this.link.setMediaPaused(false).catch(() => {});
    this.send({
      type: "config",
      config: this.source?.config ?? 0,
      tier: "live",
      reason,
    });
    this.env.onTier(this.link.memberId, "live", reason);
    this.env.onChange?.();
  }
}
