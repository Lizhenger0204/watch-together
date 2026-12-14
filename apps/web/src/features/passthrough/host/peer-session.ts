/**
 * 房主端對一位收看者的 P2P 轉碼協定（附錄 B §4、F §2、H；docs/specs/passthrough.md §5）。
 *
 * 握手：`hello` → `probe` → `probeResult` → 路徑確認為直連 → `config`＋`segtable` → `ready` →
 * `position`＋`seg` 公布 → 收看端 `req` → 送出。任一步逾期、協定錯誤、`pt-ctl` 斷線或 5 秒沒有
 * `status`／`ping`、經 TURN，都改第三層：清掉媒體暫停旗標（RTP 恢復）並送 `config { tier: 'live' }`。
 */
import { ptLog } from "../protocol/debug";
import type { HostPeerLink } from "../../transport";
import {
  type HostMessage,
  type StateMessage,
  type StatusMessage,
  type ViewerMessage,
} from "../protocol/messages";
import {
  MAX_CHANNEL_RATE_BPS,
  SHARED_CHANNEL_RATE_BPS,
  type PaceMode,
} from "../budget/pace";
import { HostPeerData } from "./peer-data";
import { AnnounceQueue } from "./announce";
import { configMessages } from "./config-message";
import { HostControlChannel } from "./peer-control";
import { PeerPace } from "./peer-pace";
import { buildSendRequest, planPosition } from "./peer-request";
import type { RoomTarget } from "./source-quality";
import type { PeerEnv, PeerSource } from "./peer-session-types";
export type { PeerEnv, PeerSource } from "./peer-session-types";
import {
  buildProbeMessage,
  evaluateHello,
  gateOpenFor,
  HOST_TIMEOUTS,
  PeerTimers,
  PERMANENT_LIVE,
  type Phase,
  relayTranscodeOk,
  shouldExtendPositionTimeout,
} from "./peer-session-rules";
export { HOST_TIMEOUTS } from "./peer-session-rules";

export class HostPeerSession {
  private phase: Phase = "hello";
  private source: PeerSource | null | undefined;
  private chunk = 0;
  private readonly timers: PeerTimers;
  private readonly data: HostPeerData;
  private epoch = -1;
  private position: Extract<HostMessage, { type: "position" }> | null = null;
  private readonly announcer: AnnounceQueue;
  private maxReqId = -1;
  private aligned = false;
  private readonly paceTracker = new PeerPace();
  private permanentLive = false;
  /** 沒有來源（`source === null`）或目前第三層的原因。 */
  private liveReason = "no-source";
  /** 進入分析／預處理等待時通知收看端的原因（例如 `transcode-preprocess`）。 */
  private waitingReason: string | null = null;
  /** 每次進入或離開 `serving` 都遞增，隔離前一個世代遲到的 `setMediaPaused(true)` 失敗。 */
  private servingGen = 0;
  private readonly control: HostControlChannel;
  private readonly unsubscribePath: () => void;

  constructor(
    readonly link: HostPeerLink,
    private readonly env: PeerEnv,
  ) {
    this.timers = new PeerTimers(env, (reason) => this.fallback(reason));
    this.data = new HostPeerData(
      link,
      env,
      (data, chunk) => env.onAudit?.(this, data, chunk),
      () => {
        ptLog("host data stalled");
        if (!link.recoverDataChannels?.()) this.fallback("data-stalled");
      },
    );
    this.announcer = new AnnounceQueue({
      source: () => this.source,
      active: () => this.phase === "serving" || this.phase === "ready",
      deliver: (seg) => {
        if (this.phase !== "serving") return;
        if (this.env.onSegment) this.env.onSegment(this, seg);
        else this.send(seg);
      },
      yieldTick: () => this.env.clock.sleep(0),
      onError: (index) => ptLog("segment-package-error", index),
    });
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

  get tier(): "transcode" | "live" | "pending" {
    if (this.phase === "live") return "live";
    if (this.phase !== "serving") return "pending";
    return "transcode";
  }

  get currentSource(): PeerSource | null | undefined {
    return this.source;
  }

  private get sender() {
    return this.data.sender;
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

  /** 換片時從 `probe` 開始新 config。null 表示無轉碼片源，切到第三層並附上原因。 */
  setSource(source: PeerSource | null, reason = "no-source") {
    this.waitingReason = null;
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

  /** 換片當下立即停用舊握手與計時器，保留資料頻道供合規收尾與畫質檢查（passthrough-preprocess.md §4）。 */
  beginSourceSwitch() {
    if (this.phase === "closed" || this.phase === "live") return;
    this.servingGen++;
    if (this.phase === "hello") {
      this.source = undefined;
      return;
    }
    this.clearTimers();
    this.source = undefined;
    this.resetForProbe(false);
    this.phase = "probe";
  }

  /** 換片進入分析或預處理：立刻停止舊握手、資料頻道與所有逾時計時器，進入等待（passthrough-preprocess.md §4）。 */
  enterWaiting(reason?: string) {
    if (this.phase === "closed") return;
    this.waitingReason = reason ?? null;
    if (this.phase === "hello") {
      this.source = undefined;
      return;
    }
    if (this.phase === "live" && (this.permanentLive || !this.control.open))
      return;
    this.clearTimers();
    this.source = undefined;
    this.resetForProbe(true);
    this.phase = "probe";
    if (reason) this.sendPending(reason);
    this.env.onTier(this.link.memberId, "pending");
  }

  /**
   * 房主改畫質、改上傳頻寬或換片後，讓先前落到第三層的可恢復連線重新選層（passthrough.md §7）。
   * 協定錯誤、資料頻道關閉、瀏覽器無 MSE 等不可恢復原因維持第三層。
   */
  retry(source: PeerSource | null, reason = "no-source") {
    this.waitingReason = null;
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

  applyRoomTarget(target: RoomTarget, reason: string, sourceVideoCap?: number) {
    if (this.data.exceeds(target, sourceVideoCap)) this.fallback(reason);
  }

  drainData() {
    this.data.drain();
  }

  private resetForProbe(closeData = false) {
    this.servingGen++;
    if (closeData) this.data.close();
    else this.drainData();
    this.epoch = -1;
    this.position = null;
    this.announcer.clear();
    this.aligned = false;
    this.capable = false;
  }

  private clearTimers() {
    this.timers.clearAll();
  }

  private sendPending(reason: string) {
    this.send({ type: "config", config: 0, tier: "pending", reason });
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
    this.servingGen++;
    this.clearTimers();
    this.unsubscribePath();
    this.data.close();
  }

  // ── 控制頻道

  private send(message: HostMessage) {
    this.control.send(message);
  }

  private arm(ms: number, reason: string) {
    this.timers.arm(ms, reason);
  }

  private disarm() {
    this.timers.disarm();
  }

  private heard() {
    this.timers.armSilence(
      this.phase === "serving" && this.source != null && this.link.mediaPaused,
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
      case "hello": {
        if (this.phase !== "hello") return this.fallback("protocol");
        const checked = evaluateHello(m, this.link.sctpMaxMessageSize);
        if (!checked.ok) return this.fallback(checked.reason);
        this.chunk = checked.chunk;
        if (this.source === null) return this.fallback(this.liveReason);
        if (this.source === undefined) {
          this.disarm();
          this.phase = "probe";
          if (this.waitingReason) this.sendPending(this.waitingReason);
          return;
        }
        return this.probe();
      }
      case "probeResult":
        if (this.phase !== "probe" || m.config !== this.source?.config) return;
        if (!m.video || (this.source.model.audio && !m.audio))
          return this.fallback("codec");
        this.phase = "path";
        return this.checkPath();
      case "ready":
        return this.onReady(m.config, m.epoch);
      case "req":
        return this.onReq(m);
      case "cancel":
        if (m.drain) this.sender?.cancelAndDrain(m.reqId);
        else this.sender?.cancel(m.reqId);
        return;
      case "status": {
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
        this.pace(m);
        if (m.state === "stuck")
          this.send({ type: "reposition", config: m.config });
        this.awaitingClick = m.state === "awaitingClick";
        this.env.onStatus?.(this, m);
        const hostState = this.env.state();
        const entryStart =
          this.position !== null
            ? this.source.model.plan.rows[this.position.entry]?.[0]
            : undefined;
        if (
          shouldExtendPositionTimeout({
            aligned: this.aligned,
            viewerState: m.state,
            hostPlaying: hostState?.playing,
            hostMediaTime: hostState?.mediaTime,
            entryStart,
          })
        )
          this.arm(HOST_TIMEOUTS.position, "position");
        if (this.source && this.epoch >= 0)
          this.announcer.around(
            this.source,
            m.presentedTime,
            this.position?.entry ?? 0,
          );
        return;
      }
      case "quota":
        if (
          this.paceTracker.onQuota(m, this.source?.config, this.epoch) ===
          "demote"
        )
          return this.fallback("quota");
        return;
      case "fail":
        if (!this.source || m.config !== this.source.config) return;
        return this.fallback(`fail-${m.reason}`);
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
    this.send(buildProbeMessage(source));
    this.arm(HOST_TIMEOUTS.probe, "probe");
  }

  // ── TURN 閘門（附錄 H）

  private checkPath() {
    const path = this.link.path();
    if (path === "relay" && !this.transcodeOverRelay())
      return this.fallback("relay");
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
    if (path === "relay" && !this.transcodeOverRelay()) this.fallback("relay");
  }

  /**
   * 第二層預估位元率在播放中更新後：經 TURN 的人超過 8 Mbps 就改走別層（附錄 H、T-151）。
   * 含還在準備 init 的 `path` 階段（`sendConfig` 等完 init 也會再核對）。有改層時回 true。
   */
  recheckRelay(): boolean {
    const { phase } = this;
    if (phase !== "ready" && phase !== "serving" && phase !== "path")
      return false;
    if (this.link.path() !== "relay" || this.transcodeOverRelay()) return false;
    this.sender?.setGate(false);
    this.fallback("relay");
    return true;
  }

  private transcodeOverRelay() {
    return relayTranscodeOk(this.source);
  }

  private gateOpen() {
    return gateOpenFor(this.link.path(), this.source);
  }

  private async sendConfig() {
    const source = this.source!;
    const { store } = source;
    const init = await Promise.all(
      store.tracks().map((t) => store.init(t)),
    ).catch(() => null);
    if (this.source !== source || this.phase !== "path") return;
    if (!init) return this.fallback("package-init");
    // 等 init 期間路徑或預估可能已變（例如預估跨過 TURN 8 Mbps）：發 config 前重新核對。
    if (!this.gateOpen()) return this.checkPath();
    this.paceTracker.configure(source.config);
    for (const message of configMessages(source, this.chunk, init))
      this.send(message);
    this.phase = "ready";
    this.arm(HOST_TIMEOUTS.ready, "ready");
    this.env.onChange?.();
  }

  // ── 定位與送出

  /** 支援轉碼且路徑符合閘門。 */
  capable = false;
  /** 這次直播已對齊過一次（附錄 I §2 的參與者條件）。 */
  private everAligned = false;
  /** 最近一則 status 是「點擊開始觀看」。 */
  private awaitingClick = false;

  get waitParticipant(): boolean {
    return this.phase === "serving" && this.everAligned && !this.awaitingClick;
  }
  get paceMode(): PaceMode {
    return this.paceTracker.mode;
  }

  get catchingUp() {
    return this.paceTracker.catchingUp;
  }

  permitsSegment(index: number | null): boolean {
    return this.paceTracker.permits(index, this.source?.model.plan.rows ?? []);
  }

  private pace(status: StatusMessage) {
    const { changed, refill, mode } = this.paceTracker.update(
      status,
      this.source?.bitrate ?? 0,
    );
    if (changed) this.sender?.setMode(mode);
    else if (mode === "pause") this.sender?.wake();
    if (refill) this.env.onChange?.();
  }

  /** 預算給的配速上限（附錄 C §5）；沒有預算分配時不設上限（只有 100 Mbps）。 */
  private rate(catchingUp: boolean): number | null {
    if (this.env.budget) {
      const choice = this.env.budget(this, catchingUp);
      if (typeof choice === "number")
        return Math.min(choice, this.channelRateLimit());
      if (choice === null) this.fallback("budget");
      else if (choice === "wait")
        this.arm(HOST_TIMEOUTS.transcode, "transcode");
      return null;
    }
    return this.channelRateLimit();
  }

  private channelRateLimit() {
    return this.link.recoveringDataChannels
      ? SHARED_CHANNEL_RATE_BPS
      : MAX_CHANNEL_RATE_BPS;
  }

  /** 房間重新分配後由引擎呼叫：更新配速上限，放不下就改第三層。 */
  applyBudget() {
    if (this.phase !== "serving" && this.phase !== "ready") return;
    const rate = this.rate(this.catchingUp);
    if (rate === null) return;
    if (this.sender) this.sender.capBps = rate;
  }

  private onReady(config: number, epoch: number) {
    const source = this.source;
    if (!source || config !== source.config) return;
    if (this.phase !== "ready" && this.phase !== "serving") return;
    if (epoch < this.epoch) return;
    if (this.position?.config === config && this.position.epoch === epoch)
      return this.send(this.position);
    this.env.onNewEpoch?.(this, epoch);
    const refill = this.paceTracker.enterNewEpoch();
    const cap = this.rate(true);
    if (cap === null) return;
    // 新 epoch 的超前量從 0 起算：快速補（附錄 C §3、§4 條件 1）。
    const r = Math.min(cap, MAX_CHANNEL_RATE_BPS);
    const planned = planPosition({
      source,
      state: this.env.state(),
      hostClock: this.env.hostClock(),
      memberId: this.link.memberId,
      rateBps: r,
      hostRate: this.env.hostRate?.(),
      leadBytes: this.paceTracker.leadBytes,
    });
    if (!planned) return this.fallback("entry");
    const { entry, until, waitMs } = planned;
    this.epoch = epoch;
    this.aligned = false;
    this.data.start(source, this.chunk, cap, this.gateOpen(), (request) =>
      this.permitsSegment(request.index),
    );
    this.position = {
      type: "position",
      config,
      epoch,
      entry,
      until,
      rateHint: Math.round(r),
    };
    // 先送定位當下的 seekId（F §2）。
    const state = this.env.state();
    if (state) this.sendState(state);
    this.send(this.position);
    this.announcer.from(source, entry, until);
    this.arm(HOST_TIMEOUTS.position + waitMs, "position");
    if (refill) this.env.onChange?.();
    if (this.phase === "ready") {
      this.phase = "serving";
      const gen = ++this.servingGen;
      void this.link.setMediaPaused(true).catch(() => {
        if (this.servingGen === gen && this.phase === "serving")
          this.fallback("pause");
      });
      this.env.onTier(this.link.memberId, "transcode");
    }
    this.heard();
  }

  private onReq(m: Extract<ViewerMessage, { type: "req" }>) {
    if (m.reqId <= this.maxReqId) return this.fallback("protocol");
    this.maxReqId = m.reqId;
    // 收尾時略過舊請求。新 config 的 start() 會重設 draining，讓新請求正常送出。
    if (this.data.draining) return;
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

  /** 改第三層：RTP 恢復、通知收看端用 srcObject（附錄 F §2、B §7）。 */
  fallback(reason: string) {
    if (this.phase === "live" || this.phase === "closed") return;
    ptLog("host fallback", reason, this.phase);
    this.phase = "live";
    this.servingGen++;
    this.liveReason = reason;
    if (PERMANENT_LIVE.has(reason) || reason.startsWith("protocol"))
      this.permanentLive = true;
    this.clearTimers();
    this.data.close();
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
