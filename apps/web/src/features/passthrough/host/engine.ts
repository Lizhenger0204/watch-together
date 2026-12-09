/**
 * 房主端原片直送引擎：把傳輸層的 link、片源與房主 `<video>` 接起來（docs/specs/passthrough.md）。
 *
 * P2P 時房間層一律把 `hook` 交給 `createHostTransport({ passthrough })`（T-152）：「原片直送」開關
 * 關閉時只是不送原片（`RoomTarget.allowOriginal`），照樣走第二層。每次換片配發新的 `config`。
 */
import { ROOM_QUALITY_FALLBACK_REASON } from "@project/shared";
import type { SignalAck } from "../../../lib/signal";
import { resolvePassthroughSource } from "../../source/passthrough-source";
import type { HostPassthroughHook, HostPeerLink } from "../../transport";
import { ptLog } from "../protocol/debug";
import type { StateMessage } from "../protocol/messages";
import { SwarmHost } from "../swarm/host";
import type { SwarmHostRequest } from "../swarm/host-pairs";
import {
  TranscodeManager,
  type TranscodeStoreFactory,
} from "../transcode/manager";
import {
  allocateSessionSeat,
  computeRelayedLabels,
  relayLabelsEqual,
} from "./engine-allocation";
import {
  initialHostView,
  realEnv,
  type MemberTier,
  type PassthroughHostEnv,
  type PassthroughHostView,
} from "./engine-view";
import { HostWaitGlue } from "./engine-wait";
import { HostStateTracker } from "./host-state";
import { HostPeerSession, type PeerSource } from "./peer-session";
import { SegmentStore } from "./segment-store";
import { SendMeter } from "./send-meter";
import { openSource } from "./source-model";
import {
  sameRoomTarget,
  sourceQuality,
  type RoomTarget,
} from "./source-quality";

export type { MemberTier, PassthroughHostView } from "./engine-view";

export class PassthroughHost {
  readonly hook: HostPassthroughHook = {
    onPeerLink: (link) => this.addLink(link),
  };
  private sessions = new Map<HostPeerLink, HostPeerSession>();
  private source: PeerSource | null = null;
  private config = 0;
  private tracker: HostStateTracker | null = null;
  private fileToken = 0;
  private view: PassthroughHostView = initialHostView();
  private waitGlue: HostWaitGlue;
  /** 第三層的現行 P2P maxBitrate（房間畫質解析後）。 */
  private liveBitrate = 8_000_000;
  /** 第三層的目標高度（null = 原片解析度）。 */
  private liveHeight: number | null = null;
  private roomTarget: RoomTarget | null = null;
  /** 改畫質、改上傳或換片後，允許先前落到第三層的可恢復連線重新選層。 */
  private pendingRetryLive = false;
  private applyingRoomTarget = false;
  private rebalancing = false;
  /** 第二層（ADR 0007 D6）：一種畫質只轉一份。 */
  private transcode: TranscodeManager;
  /** 這個片源上已試過原片並降到第二層的連線：第二層不能用時不回頭再試原片。 */
  private rejectedOriginal = new WeakMap<HostPeerSession, PeerSource>();
  private readonly meter = new SendMeter();
  private meterTimer: unknown = null;
  /** 等第二層試轉結果的收看者（試轉完成時 setSource，失敗時第三層）。 */
  private awaiting = new Set<HostPeerSession>();
  private listeners = new Set<() => void>();
  private swarmRequest: ((m: SwarmHostRequest) => Promise<SignalAck>) | null =
    null;
  /** 種子式散布（ADR 0007 D13、附錄 D）：房主協調；開關預設關閉。 */
  readonly swarm = new SwarmHost({
    request: (m) =>
      this.swarmRequest
        ? this.swarmRequest(m)
        : Promise.reject(new Error("offline")),
    now: () => this.env.hostClock(),
    uploadBps: () => this.view.uploadBps,
    liveBitrate: () => this.liveBitrate,
    state: () => this.state(),
    rebalance: () => this.rebalance(),
  });

  /** 房間層提供帶 ack 的信令請求（`swarm:*`，附錄 G）；null = 沒有連線。 */
  setSwarmRequest(
    request: ((m: SwarmHostRequest) => Promise<SignalAck>) | null,
  ) {
    this.swarmRequest = request;
  }

  constructor(
    private readonly env: PassthroughHostEnv = realEnv(),
    createTranscodeStore?: TranscodeStoreFactory,
  ) {
    this.waitGlue = new HostWaitGlue({
      now: () => this.env.now(),
      setInterval: (fn, ms) => this.env.setInterval(fn, ms),
      clearInterval: (id) => this.env.clearInterval(id),
      tracker: () => this.tracker,
      state: () => this.state(),
      isWaiting: () => this.view.waiting !== null,
      onWaitingChange: (waiting) => this.update({ waiting }),
      onDegrade: (memberId, reason) => {
        for (const s of this.sessions.values())
          if (s.link.memberId === memberId) s.demote(`wait-${reason}`);
      },
    });
    this.transcode = new TranscodeManager(
      () => ++this.config,
      createTranscodeStore,
    );
    this.transcode.onChange = () => this.applySource();
    // 同一批估計更新：先讓所有經 TURN 而超過 8 Mbps 的人降層（期間擱置分配，免得拿還沒降層的人的預留
    // 去判斷別人），最後才重新分配一次。
    this.transcode.onEstimate = (rebalance, lower) => {
      if (this.rebalancing) return;
      if (lower) {
        // 預估明顯下降：先前因預算或 TURN 上限降到第三層的人重選（applySource 的 retryLive）。
        this.pendingRetryLive = true;
        if (!this.view.analyzing && !this.transcode.pending) this.applySource();
      }
      let moved = false;
      this.rebalancing = true;
      try {
        for (const session of this.sessions.values())
          moved = session.recheckRelay() || moved;
      } finally {
        this.rebalancing = false;
      }
      if (rebalance || moved) this.rebalance();
    };
    // 播放中變慢：第二層的人一律改第三層（BUG-012：畫質低於片源時不改送原片）。
    this.transcode.onSlow = () => {
      for (const s of this.sessions.values())
        if (s.tier === "transcode") s.fallback("transcode-slow");
    };
  }

  /** 片源分析結果的影像高度與 FPS（開播前上傳預估用）；還沒分析完或不能原片直送時 null。 */
  get sourceVideo(): { height: number; frameRate: number } | null {
    return this.source ? sourceQuality(this.source.model) : null;
  }

  /**
   * 房間畫質（解析度、FPS、畫質等級）與原片直送開關（T-152）；低於片源或不允許原片時先試第二層（D8），
   * 變更時讓可恢復的第三層重選。
   */
  setRoomTarget(target: RoomTarget) {
    const changed =
      !this.roomTarget || !sameRoomTarget(this.roomTarget, target);
    this.roomTarget = target;
    this.liveBitrate = target.maxBitrate;
    this.liveHeight = target.targetHeight;
    this.refreshRelay();
    if (changed) {
      this.rejectedOriginal = new WeakMap();
      this.pendingRetryLive = true;
      // 先得知新畫質是否開始試轉。舊資料頻道關掉以前，先擱置同步觸發的重選層與預算分配。
      this.applyingRoomTarget = true;
      try {
        this.transcode.setTarget(target);
        const reason = this.transcode.pending
          ? "transcode-pending"
          : ROOM_QUALITY_FALLBACK_REASON;
        for (const session of this.sessions.values())
          session.applyRoomTarget(target, reason);
      } finally {
        this.applyingRoomTarget = false;
      }
      this.applySource();
    }
    if (!this.transcode.pending) this.rebalance();
  }

  /**
   * 這位收看者此刻該用哪個來源（passthrough.md §8，BUG-012）：畫質低於片源時只用第二層，
   * 試轉中（null，先等）或不能用（null，第三層、原因見 `liveReason()`）都**絕不送原片**。
   */
  private preferred(): PeerSource | null {
    if (this.transcode.required()) return this.transcode.source;
    return this.source;
  }

  /** `preferred()` 為 null 時的第三層原因。 */
  private liveReason(): string {
    if (!this.source || !this.transcode.required()) return "no-source";
    return this.transcodeReason();
  }

  private transcodeReason(): string {
    return this.transcode.issue?.reason ?? "transcode-unavailable";
  }

  /** 降一層的下一個來源：原片 → 第二層（試轉中先等）；第二層 → null（第三層）。 */
  private nextSource(
    session: HostPeerSession,
    current: PeerSource,
  ): PeerSource | null | "wait" {
    if (current === this.source) this.rejectedOriginal.set(session, current);
    if (current.tier === "transcode" || !session.h264) return null;
    if (this.transcode.source) return this.transcode.source;
    if (!this.transcode.demand()) return null;
    this.awaiting.add(session);
    return "wait";
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getView = () => this.view;

  private update(patch: Partial<PassthroughHostView>) {
    this.view = { ...this.view, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  attachVideo(video: HTMLVideoElement | null) {
    this.tracker?.destroy();
    this.waitGlue.attach(video);
    this.tracker = video
      ? new HostStateTracker(video, this.env, (state) => this.broadcast(state))
      : null;
    if (this.tracker) this.tracker.config = this.source?.config ?? 0;
  }

  /** 換片（或清除）。分析失敗時全房第三層，原因顯示給房主。 */
  async setFile(file: Blob | null) {
    const token = ++this.fileToken;
    this.source = null;
    // 分析中不要把收看者推到第三層（applySource 在分析中遇到 null 會略過）。
    this.update({ analyzing: !!file, sourceIssue: null, audioNotice: null });
    this.transcode.setSource(null, null);
    if (!file) {
      this.applySource();
      return;
    }
    try {
      const resolved = await resolvePassthroughSource(file);
      const opened = await openSource(resolved.blob);
      if (token !== this.fileToken) return;
      ptLog("host source", opened.ok ? "ok" : opened.reason);
      if (!opened.ok) {
        this.update({ analyzing: false, sourceIssue: opened.reason });
        this.applySource();
        return;
      }
      this.config++;
      const store = new SegmentStore(opened.model);
      this.rejectedOriginal = new WeakMap();
      this.pendingRetryLive = true;
      this.source = {
        config: this.config,
        model: opened.model,
        bitrate: opened.model.bitrate,
        store,
        tier: "passthrough",
      };
      this.transcode.setSource(opened.model, store);
      if (this.tracker) this.tracker.config = this.config;
      this.update({ analyzing: false, audioNotice: opened.model.audioNotice });
      this.applySource();
    } catch {
      if (token !== this.fileToken) return;
      const reason = "source-error";
      ptLog("host source error", reason);
      this.source = null;
      this.transcode.setSource(null, null);
      this.update({ analyzing: false, sourceIssue: reason });
      this.applySource();
    }
  }

  private applySource() {
    if (this.applyingRoomTarget) return;
    const transcoded = this.transcode.source;
    const issue = this.transcode.issue;
    if (this.view.transcodeIssue !== issue)
      this.update({ transcodeIssue: issue });
    if (!this.transcode.pending)
      for (const session of [...this.awaiting]) {
        this.awaiting.delete(session);
        if (transcoded) session.setSource(transcoded);
        else session.fallback(this.transcodeReason());
      }
    const preferred = this.preferred();
    if (!preferred && (this.view.analyzing || this.transcode.pending)) {
      if (this.transcode.pending) {
        for (const session of this.sessions.values()) {
          session.drainData();
          if (
            session.tier === "live" &&
            this.view.reasons[session.link.memberId] ===
              ROOM_QUALITY_FALLBACK_REASON
          )
            session.retry(null, "transcode-pending");
        }
      }
      return;
    }
    const reason = this.liveReason();
    const retryLive =
      this.pendingRetryLive && !this.view.analyzing && !this.transcode.pending;
    if (retryLive) this.pendingRetryLive = false;
    for (const session of this.sessions.values()) {
      if (this.awaiting.has(session)) continue;
      if (retryLive && session.tier === "live") {
        session.retry(preferred, reason);
        continue;
      }
      const current = session.currentSource;
      if (current?.tier === "transcode") {
        // 第二層的人：重新產生（新 config）時跟著換；第二層不能用時，畫質不低於片源且沒被原片拒絕者
        // 回第一層，其餘第三層（畫質低於片源時 preferred 為 null，不送原片）。
        if (transcoded && current.config !== transcoded.config)
          session.setSource(transcoded);
        else if (!transcoded) {
          if (preferred && this.rejectedOriginal.get(session) !== preferred)
            session.setSource(preferred);
          else session.fallback(this.transcodeReason());
        }
        continue;
      }
      if (current !== preferred) session.setSource(preferred, reason);
    }
  }

  private state(): StateMessage | null {
    return this.tracker?.state() ?? null;
  }

  private broadcast(state: StateMessage) {
    for (const session of this.sessions.values()) session.sendState(state);
  }

  private setTier(memberId: string, tier: MemberTier, reason?: string) {
    if (
      this.view.tiers[memberId] === tier &&
      this.view.reasons[memberId] === reason
    )
      return;
    const reasons = { ...this.view.reasons };
    if (reason) reasons[memberId] = reason;
    else delete reasons[memberId];
    this.update({ tiers: { ...this.view.tiers, [memberId]: tier }, reasons });
    this.refreshRelay();
  }

  /** 有連線時每秒量一次第一、二層實際上傳（send-meter.ts）；沒有連線時停表並清掉。 */
  private syncMeter() {
    if (this.sessions.size > 0) {
      this.meterTimer ??= this.env.setInterval(() => {
        const bps = this.meter.sample(this.env.now());
        if (this.view.sentBps !== bps) this.update({ sentBps: bps });
      }, 1000);
      return;
    }
    if (this.meterTimer !== null) this.env.clearInterval(this.meterTimer);
    this.meterTimer = null;
    this.meter.reset();
    if (this.view.sentBps !== null) this.update({ sentBps: null });
  }

  private refreshRelay() {
    const relayed = computeRelayedLabels(
      this.sessions.values(),
      this.source,
      this.liveHeight,
    );
    if (!relayLabelsEqual(this.view.relayed, relayed)) this.update({ relayed });
  }

  /** 房主在畫質面板選的上傳頻寬；改了就重新選層與分配，並更新第二層自動安全上限。 */
  setUploadBps(bps: number) {
    if (!(bps > 0) || bps === this.view.uploadBps) return;
    this.update({ uploadBps: bps });
    this.transcode.setUploadBps(bps);
    this.rejectedOriginal = new WeakMap();
    this.pendingRetryLive = true;
    if (!this.view.analyzing && !this.transcode.pending) this.applySource();
    this.rebalance();
  }

  /** 附錄 C §5：依加入順序分配；回傳這位收看者的配速，放不下原片時 null。 */
  private budget(
    session: HostPeerSession,
    catchingUp: boolean,
  ): number | PeerSource | null | "wait" {
    // 換片分析期間 this.source 暫時為 null，沿用連線當下仍在播的片源模型，避免被誤判為 budget 降層。
    const model =
      this.source?.model ??
      (this.view.analyzing ? session.currentSource?.model : undefined);
    if (!model) return null;
    // BUG-012：新畫質正在試轉時，阻止握手中的人開始接收舊畫質。
    if (this.transcode.pending && this.transcode.required()) return "wait";
    // 開啟散布且這一群排得出轉送時，依附錄 D §8 配速；否則照附錄 C §5。
    const shared = this.swarm.rate(session, catchingUp);
    if (shared !== undefined) return shared;
    const decision = allocateSessionSeat({
      sessions: [...this.sessions.values()],
      session,
      catchingUp,
      uploadBps: this.view.uploadBps,
      sourceBps: model.bitrate,
      transcodeBps: this.transcode.bitrate,
      liveMaxBitrate: this.liveBitrate,
    });
    if (decision.kind === "transcode") {
      const current = session.currentSource;
      return current ? this.nextSource(session, current) : null;
    }
    return decision.kind === "rate" ? decision.rateBps : null;
  }

  private rebalance() {
    if (
      this.applyingRoomTarget ||
      this.rebalancing ||
      !this.source ||
      this.view.analyzing
    )
      return;
    this.rebalancing = true;
    try {
      for (const session of this.sessions.values()) session.applyBudget();
      this.transcode.noteAllocated();
    } finally {
      this.rebalancing = false;
    }
  }

  private addLink(link: HostPeerLink) {
    ptLog("host link", link.memberId, !!this.source, this.view.sourceIssue);
    const session = new HostPeerSession(link, {
      clock: { now: this.env.now, sleep: this.env.sleep },
      setTimeout: this.env.setTimeout,
      clearTimeout: this.env.clearTimeout,
      hostClock: this.env.hostClock,
      state: () => this.state(),
      hostRate: () => this.tracker?.intendedRate() ?? 0,
      onTier: (memberId, tier, reason) => {
        this.setTier(memberId, tier, reason);
        if (tier === "live") this.waitGlue.remove(memberId);
      },
      budget: (s, catchingUp) => this.budget(s, catchingUp),
      nextSource: (s, current) => this.nextSource(s, current),
      onChange: () => {
        const current = this.sessions.get(link);
        if (current) this.swarm.update(current);
        this.rebalance();
        this.refreshRelay();
      },
      onSwarm: (s, m) => this.swarm.control(s, m),
      onSegment: (s, m) => this.swarm.announce(s, m),
      onAudit: (s, data, chunk) => this.swarm.auditData(s, data, chunk),
      paceSwarm: this.swarm.pace,
      countSent: (bytes) => this.meter.count(bytes),
      onStatus: (s, m) => {
        this.swarm.status(s, m);
        this.waitGlue.onStatus(s.link.memberId, m, s.waitParticipant);
      },
      onNewEpoch: (s, epoch) => {
        this.swarm.newEpoch(s);
        this.waitGlue.onNewEpoch(s.link.memberId, epoch);
      },
    });
    this.sessions.set(link, session);
    this.syncMeter();
    this.setTier(link.memberId, "pending");
    const preferred = this.preferred();
    if (preferred || (!this.view.analyzing && !this.transcode.pending))
      session.setSource(preferred, this.liveReason());
    link.closed.addEventListener(
      "abort",
      () => {
        this.sessions.delete(link);
        this.awaiting.delete(session);
        this.swarm.update(session, true);
        this.waitGlue.remove(link.memberId);
        this.rebalance();
        if (
          ![...this.sessions.keys()].some((l) => l.memberId === link.memberId)
        ) {
          const { [link.memberId]: _gone, ...rest } = this.view.tiers;
          const { [link.memberId]: _why, ...reasons } = this.view.reasons;
          void _gone;
          void _why;
          this.update({ tiers: rest, reasons });
        }
        this.refreshRelay();
        this.syncMeter();
      },
      { once: true },
    );
  }

  /** 房主按「略過並繼續」。 */
  skipWait() {
    this.waitGlue.skip();
  }

  /** 房主按「保持暫停」。 */
  keepPaused() {
    this.waitGlue.keepPaused();
  }

  destroy() {
    this.swarm.disconnected();
    this.swarmRequest = null;
    this.transcode.close();
    this.waitGlue.destroy();
    this.fileToken++;
    this.tracker?.destroy();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.syncMeter();
    this.listeners.clear();
  }
}
