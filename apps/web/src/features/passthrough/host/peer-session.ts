/**
 * 房主端對一位收看者的原片直送協定（附錄 B §4、F §2、H；docs/specs/passthrough.md §5）。
 *
 * 握手：`hello` → `probe` → `probeResult` → 路徑確認為直連 → `config`＋`segtable` → `ready` →
 * `position`＋`seg` 公布 → 收看端 `req` → 送出。任一步逾期、協定錯誤、`pt-ctl` 斷線或 5 秒沒有
 * `status`／`ping`、經 TURN，都改第三層：清掉媒體暫停旗標（RTP 恢復）並送 `config { tier: 'live' }`。
 */
import { ptLog } from "../protocol/debug";
import type { HostPeerLink, RtcDataChannel } from "../../transport";
import {
  localChunkLimit,
  negotiatedChunk,
  PASSTHROUGH_VERSION,
} from "../protocol/constants";
import {
  type HostMessage,
  type StateMessage,
  type ViewerMessage,
} from "../protocol/messages";
import { entryAfter, entryAtOrBefore } from "../segment/segtable";
import { estimateEntry } from "../sync/entry-select";
import { ROOM_WAIT } from "../sync/room-wait";
import { RELAY_VIDEO_BPS } from "../budget/allocate";
import { DataSender } from "./sender";
import { announceAround, announceRange, packageSeg } from "./announce";
import { configMessages } from "./config-message";
import { HostControlChannel } from "./peer-control";
import { buildSendRequest } from "./peer-request";
import type { PeerEnv, PeerSource } from "./peer-session-types";
export type { PeerEnv, PeerSource } from "./peer-session-types";

export const HOST_TIMEOUTS = {
  hello: 5_000,
  probe: 3_000,
  path: 5_000,
  ready: 5_000,
  silence: 5_000,
  position: 10_000,
  /** 等第二層試轉（引擎稍後 setSource 或 fallback）。 */
  transcode: 15_000,
} as const;

/** 收看端 `fail` 裡可以先降到第二層的原因（附錄 B §4 第 6 步）。 */
const DEMOTABLE = new Set(["mse", "append", "quota"]);
/** 同一條連線上不可恢復的降層原因（附錄 B §7：協定錯誤、頻道關閉、裝置無 MSE、hello 未通）。 */
const PERMANENT_LIVE = new Set([
  "ctl-closed",
  "caps",
  "chunk",
  "timeout-hello",
]);

type Phase =
  "hello" | "probe" | "path" | "ready" | "serving" | "live" | "closed";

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
  private maxReqId = -1;
  private aligned = false;
  private quotas = 0;
  private permanentLive = false;
  /** 沒有來源（`source === null`）或目前第三層的原因。 */
  private liveReason = "no-source";
  private readonly control: HostControlChannel;
  private readonly unsubscribePath: () => void;

  constructor(
    readonly link: HostPeerLink,
    private readonly env: PeerEnv,
  ) {
    this.control = new HostControlChannel(link.control, {
      onOpen: () => {
        ptLog("host ctl open");
        this.arm(HOST_TIMEOUTS.hello, "hello");
      },
      onMessage: (message) => this.onControlMessage(message),
      onInvalid: () => {
        if (this.phase !== "closed") this.fallback("protocol");
      },
      onClose: () => this.fallback("ctl-closed"),
    });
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

  get currentEpoch() {
    return this.epoch;
  }

  get canSwarm() {
    return (
      (this.phase === "ready" || this.phase === "serving") &&
      this.link.path() === "direct"
    );
  }

  sendSwarm(message: HostMessage) {
    this.send(message);
  }

  /** 換片或開始原片直送：新的 config 從 `probe` 重新開始。null = 不送原片（第三層，原因 `reason`）。 */
  setSource(source: PeerSource | null, reason = "no-source") {
    this.source = source;
    if (!source) this.liveReason = reason;
    if (
      this.phase === "closed" ||
      this.phase === "live" ||
      this.phase === "hello"
    )
      return;
    this.resetForProbe();
    if (!source) {
      this.fallback(reason);
      return;
    }
    this.probe();
  }

  /**
   * 房主改畫質、改上傳頻寬或換片後，讓先前落到第三層的可恢復連線重新選層（passthrough.md §7）。
   * 協定錯誤、資料頻道關閉、瀏覽器無 MSE 等不可恢復原因維持第三層。
   */
  retry(source: PeerSource | null, reason = "no-source") {
    if (this.phase === "closed" || this.phase === "hello") {
      this.source = source;
      if (!source) this.liveReason = reason;
      return;
    }
    if (this.phase !== "live") {
      if (this.source !== source) this.setSource(source, reason);
      return;
    }
    if (this.permanentLive || !this.control.open) return;
    if (!source) return this.relabel(reason);
    this.source = source;
    this.resetForProbe();
    this.env.onTier(this.link.memberId, "pending");
    this.probe();
  }

  private resetForProbe() {
    this.sender?.cancelWhere(() => true);
    this.epoch = -1;
    this.position = null;
    this.announced.clear();
    this.aligned = false;
    // 換 config：quota 次數（附錄 F §2「同一 config 第 3 次」）與能力判斷重新來過。
    this.quotas = 0;
    this.capable = false;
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

  // ── 控制頻道

  private send(message: HostMessage) {
    this.control.send(message);
  }

  private arm(ms: number, reason: string) {
    this.env.clearTimeout(this.timer);
    this.timer = this.env.setTimeout(
      () =>
        reason === "position"
          ? this.demote("timeout-position")
          : this.fallback(`timeout-${reason}`),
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

  private onControlMessage(message: ViewerMessage) {
    if (this.phase === "closed") return;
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
        if (this.source === null) return this.fallback(this.liveReason);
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
          if (next === "wait")
            return this.arm(HOST_TIMEOUTS.transcode, "transcode");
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
        if (++this.quotas >= 3) return this.demote("quota");
        return;
      case "fail":
        return DEMOTABLE.has(m.reason)
          ? this.demote(`fail-${m.reason}`)
          : this.fallback(`fail-${m.reason}`);
      case "dataReady":
      case "streaming":
        this.heard();
        return;
      default:
        this.env.onSwarm?.(this, m);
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

  // ── 原片閘門（附錄 H）

  private checkPath() {
    const path = this.link.path();
    if (path === "relay" && !this.transcodeOverRelay()) return this.useRelay();
    if (this.gateOpen()) {
      this.capable = true;
      if (this.rate(true) === null) return;
      return void this.sendConfig();
    }
    this.arm(HOST_TIMEOUTS.path, "path");
  }

  private onPath() {
    this.env.onChange?.();
    if (this.phase === "path") return this.checkPath();
    if (this.phase !== "ready" && this.phase !== "serving") return;
    const path = this.link.path();
    this.sender?.setGate(this.gateOpen());
    if (path === "relay" && !this.transcodeOverRelay()) this.useRelay();
  }

  private transcodeOverRelay() {
    return (
      this.source?.tier === "transcode" &&
      (this.source.videoBitrate ?? Infinity) <= RELAY_VIDEO_BPS
    );
  }

  private gateOpen() {
    const path = this.link.path();
    return path === "direct" || (path === "relay" && this.transcodeOverRelay());
  }

  private useRelay() {
    const next = this.source && this.env.nextSource?.(this, this.source);
    if (next === "wait") return this.arm(HOST_TIMEOUTS.transcode, "transcode");
    if (
      next?.tier === "transcode" &&
      (next.videoBitrate ?? Infinity) <= RELAY_VIDEO_BPS
    )
      this.setSource(next);
    else this.fallback("relay");
  }

  private async sendConfig() {
    const source = this.source!;
    const { store } = source;
    const init = await Promise.all(store.tracks().map((t) => store.init(t)));
    if (this.source !== source || this.phase !== "path") return;
    for (const message of configMessages(source, this.chunk, init))
      this.send(message);
    this.phase = "ready";
    this.arm(HOST_TIMEOUTS.ready, "ready");
    this.env.onChange?.();
  }

  // ── 定位與送出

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
    if (this.env.budget) {
      const choice = this.env.budget(this, catchingUp);
      if (typeof choice === "number") return choice;
      if (choice === null) this.fallback("budget");
      else if (choice === "wait")
        this.arm(HOST_TIMEOUTS.transcode, "transcode");
      else this.setSource(choice);
      return null;
    }
    const b = this.source?.bitrate ?? 8_000_000;
    return Math.max(8_000_000, (catchingUp ? 6 : 1.5) * b);
  }

  /** 房間重新分配後由引擎呼叫：更新配速，放不下就改第三層。 */
  applyBudget() {
    if (this.phase !== "serving" && this.phase !== "ready") return;
    const rate = this.rate(this.catchingUp);
    if (rate === null) return;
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
    if (budgeted === null) return;
    const r = budgeted;
    const end = source.model.timeline.interval.end;
    const estimate = estimateEntry({
      t,
      rho,
      b: source.bitrate,
      r,
      end,
      kp: rows[kpIndex]![0],
      kn: knIndex === null ? null : rows[knIndex]![0],
      waitExempt,
    });
    if (estimate.entry === null) return this.demote("entry");
    const entry = estimate.entry === rows[kpIndex]![0] ? kpIndex : knIndex!;
    const until = waitExempt
      ? Math.min(t + ROOM_WAIT.bufferSeconds, end)
      : t + rho * estimate.seconds + Math.min(1, Math.max(0, end - t));
    this.epoch = epoch;
    this.aligned = false;
    if (!this.data || this.data.readyState === "closed") {
      this.data = this.link.openData();
      this.data.onmessage = ({ data }) =>
        this.env.onAudit?.(this, data, this.chunk);
      this.sender?.stop();
      this.sender = null;
    }
    if (!this.sender) {
      this.sender = new DataSender(
        this.data,
        this.chunk,
        this.env.clock,
        this.env.paceSwarm,
      );
    }
    this.sender!.cancelWhere(() => true);
    this.sender!.rateBps = r;
    this.sender!.setGate(this.gateOpen());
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
    // 冷跳轉時收看端還沒送出新位置的 req：先讓第二層的預轉改從新入口往後排。
    this.source!.store.focus?.(entry);
    const rows = this.source!.model.plan.rows;
    for (const k of announceRange(rows, entry, until)) this.announceIndex(k);
  }

  private announce(presented: number) {
    const source = this.source;
    if (!source || this.epoch < 0) return;
    const { rows } = source.model.plan;
    const entry = this.position?.entry ?? 0;
    for (const k of announceAround(rows, source.bitrate, presented, entry))
      this.announceIndex(k);
  }

  private announceIndex(index: number) {
    if (this.announced.has(index)) return;
    this.announced.add(index);
    const source = this.source!;
    void packageSeg(source, index).then(
      (seg) => {
        if (this.source !== source || this.phase !== "serving") return;
        if (this.env.onSegment) this.env.onSegment(this, seg);
        else this.send(seg);
      },
      (error: unknown) => {
        ptLog(
          "host packageSeg failed",
          index,
          error instanceof Error ? error.message : String(error),
        );
        if (this.source === source) this.announced.delete(index);
      },
    );
  }

  private onReq(m: Extract<ViewerMessage, { type: "req" }>) {
    if (m.reqId <= this.maxReqId) return this.fallback("protocol");
    this.maxReqId = m.reqId;
    const checked = buildSendRequest(m, {
      source: this.source,
      sender: this.sender,
      epoch: this.epoch,
      gateOpen: this.gateOpen(),
    });
    if (!checked.ok) {
      if (checked.action === "nack")
        this.send({ type: "nack", reqId: m.reqId });
      else if (checked.action === "protocol") this.fallback("protocol");
      return;
    }
    this.sender!.enqueue(checked.request);
  }

  /**
   * 降一層（附錄 B §4 第 6 步、C §3、I）：第一層 → 可用的第二層 → 第三層。
   * 第二層試轉中時先等（引擎稍後 setSource，或逾時改第三層）。
   */
  demote(reason: string) {
    if (this.phase === "live" || this.phase === "closed") return;
    const current = this.source;
    const next = current ? this.env.nextSource?.(this, current) : null;
    ptLog("host demote", reason, next === "wait" ? "wait" : !!next);
    if (next === "wait") {
      this.sender?.cancelWhere(() => true);
      return this.arm(HOST_TIMEOUTS.transcode, "transcode");
    }
    if (next) return this.setSource(next);
    this.fallback(reason);
  }

  /** 改第三層：RTP 恢復、通知收看端用 srcObject（附錄 F §2、B §7）。 */
  fallback(reason: string) {
    if (this.phase === "live" || this.phase === "closed") return;
    ptLog("host fallback", reason, this.phase);
    this.phase = "live";
    this.liveReason = reason;
    if (PERMANENT_LIVE.has(reason) || reason.startsWith("protocol"))
      this.permanentLive = true;
    this.disarm();
    this.env.clearTimeout(this.silenceTimer);
    this.sender?.stop();
    this.sender = null;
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

  /** 留在第三層但原因變了（例如試轉結果出來，BUG-012）：更新兩端的顯示。 */
  private relabel(reason: string) {
    if (this.liveReason === reason) return;
    this.liveReason = reason;
    const config = this.source?.config ?? 0;
    this.send({ type: "config", config, tier: "live", reason });
    this.env.onTier(this.link.memberId, "live", reason);
  }
}
