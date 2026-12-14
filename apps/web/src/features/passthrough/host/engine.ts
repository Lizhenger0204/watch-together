/** 房主的 P2P 轉碼傳輸，第二層不可用時退到 WebRTC 即時轉播。 */
import { ROOM_QUALITY_FALLBACK_REASON } from "@project/shared";
import type { SignalAck } from "../../../lib/signal";
import { resolvePassthroughSource } from "../../source/passthrough-source";
import type { HostPassthroughHook, HostPeerLink } from "../../transport";
import { SHARED_CHANNEL_RATE_BPS } from "../budget/pace";
import {
  preprocessOutputSize,
  preprocessSource,
  shouldPreprocess,
  type PreprocessProgress,
} from "../preprocess";
import { ptLog } from "../protocol/debug";
import type { StateMessage } from "../protocol/messages";
import { SwarmHost } from "../swarm/host";
import type { SwarmHostRequest } from "../swarm/host-pairs";
import {
  TranscodeManager,
  type TranscodeIssue,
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
import { HostPeerSession } from "./peer-session";
import { SendMeter } from "./send-meter";
import { openSource, type SourceModel } from "./source-model";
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
  private model: SourceModel | null = null;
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
  private preprocessAbort: AbortController | null = null;
  private preprocessDispose: (() => Promise<void>) | null = null;
  private preprocessIssue: TranscodeIssue | null = null;
  private pagehideHandler: (() => void) | null = null;
  private readonly meter = new SendMeter();
  private meterTimer: unknown = null;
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
    });
    this.transcode = new TranscodeManager(
      () => ++this.config,
      createTranscodeStore,
    );
    this.transcode.onChange = () => this.applySource();
    // 同一批估計更新：先讓所有經 TURN 而超過 8 Mbps 的人降層（期間擱置分配，免得拿還沒降層的人的預留
    // 去判斷別人），最後才重新分配一次。播放中只降不升：預估回落也不讓第三層的人重選，等下一個重選點
    // （改畫質、改上傳、換片、重連；passthrough-transcode.md §5），免得在門檻附近反覆換層、畫面一再中斷。
    this.transcode.onEstimate = (rebalance) => {
      if (this.rebalancing || this.applyingRoomTarget) return;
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
    // 播放中變慢：第二層的收看者改用即時轉播。
    this.transcode.onSlow = () => {
      for (const s of this.sessions.values())
        if (s.tier === "transcode") s.fallback("transcode-slow");
    };
  }

  /** 改畫質時讓可恢復的第三層連線重選。 */
  setRoomTarget(target: RoomTarget) {
    const changed =
      !this.roomTarget || !sameRoomTarget(this.roomTarget, target);
    this.roomTarget = target;
    this.liveBitrate = target.maxBitrate;
    this.liveHeight = target.targetHeight;
    this.refreshRelay();
    if (changed) {
      this.pendingRetryLive = true;
      // 先得知新畫質是否開始試轉。舊資料頻道關掉以前，先擱置同步觸發的重選層與預算分配。
      this.applyingRoomTarget = true;
      try {
        this.transcode.setTarget(target);
        const reason = this.transcode.pending
          ? "transcode-pending"
          : ROOM_QUALITY_FALLBACK_REASON;
        for (const session of this.sessions.values())
          session.applyRoomTarget(
            target,
            reason,
            this.transcode.sourceVideoCap,
          );
      } finally {
        this.applyingRoomTarget = false;
      }
      this.applySource();
    }
    if (!this.transcode.pending) this.rebalance();
  }

  private isBusySource(): boolean {
    return this.view.analyzing || this.view.preprocessing !== null;
  }

  private liveReason(): string {
    return this.model
      ? (this.preprocessIssue?.reason ??
          this.transcode.issue?.reason ??
          "transcode-unavailable")
      : "no-source";
  }

  private clearPagehide() {
    if (
      this.pagehideHandler &&
      typeof globalThis.removeEventListener === "function"
    ) {
      globalThis.removeEventListener("pagehide", this.pagehideHandler);
    }
    this.pagehideHandler = null;
  }

  private registerPagehide() {
    if (
      this.pagehideHandler ||
      typeof globalThis.addEventListener !== "function"
    )
      return;
    this.pagehideHandler = () => this.clearPreprocess("pagehide");
    globalThis.addEventListener("pagehide", this.pagehideHandler);
  }

  private clearPreprocess(reason = "replace") {
    this.clearPagehide();
    const abort = this.preprocessAbort;
    this.preprocessAbort = null;
    if (abort && !abort.signal.aborted) abort.abort(reason);
    const dispose = this.preprocessDispose;
    this.preprocessDispose = null;
    if (dispose) void dispose().catch(() => {});
  }

  /** 房主按「取消，改用即時轉播」：停止預處理、刪檔，這支片改第三層（passthrough-preprocess.md §4）。 */
  cancelPreprocess() {
    const abort = this.preprocessAbort;
    if (!abort || abort.signal.aborted) return;
    this.preprocessAbort = null;
    abort.abort("cancel");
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
    if (this.tracker) this.tracker.config = this.config;
  }

  /** 換片（或清除）。分析失敗時全房第三層，原因顯示給房主。 */
  async setFile(file: Blob | null) {
    const token = ++this.fileToken;
    this.clearPreprocess("replace");
    this.preprocessIssue = null;
    this.model = null;
    // 分析中不要把收看者推到第三層（applySource 在分析中遇到 null 會略過）。
    this.update({
      analyzing: !!file,
      preprocessing: null,
      sourceIssue: null,
      audioNotice: null,
      transcodeIssue: null,
    });
    this.transcode.setSource(null);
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
      this.model = opened.model;
      this.pendingRetryLive = true;
      const needPreprocess = await (
        this.env.shouldPreprocess ?? shouldPreprocess
      )(opened.model);
      if (token !== this.fileToken) return;
      if (!needPreprocess) {
        this.transcode.setSource(opened.model);
        this.update({
          analyzing: false,
          audioNotice: opened.model.audioNotice,
        });
        this.applySource();
        return;
      }
      const entry = opened.model.video.entry;
      const size =
        entry.kind === "video"
          ? preprocessOutputSize(entry.width, entry.height)
          : { width: 0, height: 0 };
      const controller = new AbortController();
      this.preprocessAbort = controller;
      this.registerPagehide();
      const initial: PreprocessProgress = {
        percent: 0,
        remainingSeconds: null,
        width: size.width,
        height: size.height,
      };
      this.update({
        analyzing: false,
        preprocessing: initial,
        audioNotice: opened.model.audioNotice,
      });
      const result = await (this.env.preprocess ?? preprocessSource)(
        opened.model,
        {
          signal: controller.signal,
          onProgress: (progress) => {
            if (token === this.fileToken)
              this.update({ preprocessing: progress });
          },
        },
      );
      if (this.preprocessAbort === controller) this.preprocessAbort = null;
      if (token !== this.fileToken) {
        if (result.ok) void result.dispose().catch(() => {});
        return;
      }
      if (result.ok) {
        this.preprocessDispose = result.dispose;
        this.registerPagehide();
        this.transcode.setSource(result.model, opened.model);
        this.update({ preprocessing: null });
        this.applySource();
      } else {
        this.clearPagehide();
        this.preprocessIssue = result.issue;
        this.update({ preprocessing: null, transcodeIssue: result.issue });
        this.applySource();
      }
    } catch {
      if (token !== this.fileToken) return;
      this.clearPreprocess("error");
      const reason = "source-error";
      ptLog("host source error", reason);
      this.model = null;
      this.transcode.setSource(null);
      this.update({
        analyzing: false,
        preprocessing: null,
        sourceIssue: reason,
      });
      this.applySource();
    }
  }

  private applySource() {
    if (this.applyingRoomTarget) return;
    const preferred = this.transcode.source;
    const issue = this.preprocessIssue ?? this.transcode.issue;
    if (this.view.transcodeIssue !== issue)
      this.update({ transcodeIssue: issue });
    if (!preferred && (this.isBusySource() || this.transcode.pending)) {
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
      this.pendingRetryLive && !this.isBusySource() && !this.transcode.pending;
    if (retryLive) this.pendingRetryLive = false;
    for (const session of this.sessions.values()) {
      if (session.tier === "live") {
        if (retryLive) session.retry(preferred, reason);
        continue;
      }
      if (session.currentSource !== preferred) {
        session.setSource(preferred, reason);
      }
    }
    this.rebalance();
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

  /** 有連線時每秒量一次第二層實際上傳（send-meter.ts）；沒有連線時停表並清掉。 */
  private syncMeter() {
    if (this.sessions.size > 0) {
      if (this.meterTimer === null) this.meter.start(this.env.now());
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
      this.model ? sourceQuality(this.model).height : 0,
      this.liveHeight,
    );
    if (!relayLabelsEqual(this.view.relayed, relayed)) this.update({ relayed });
  }

  /** 房主在畫質面板選的上傳頻寬；改了就重新選層與分配，並更新第二層自動安全上限。 */
  setUploadBps(bps: number) {
    if (!(bps > 0) || bps === this.view.uploadBps) return;
    this.update({ uploadBps: bps });
    // 先套用新版預算，再讓已降層的人重選。避免這次剛降層的人被同一操作立刻升回。
    this.applyingRoomTarget = true;
    try {
      this.transcode.setUploadBps(bps);
    } finally {
      this.applyingRoomTarget = false;
    }
    this.pendingRetryLive = true;
    if (!this.isBusySource() && !this.transcode.pending) this.applySource();
    this.rebalance();
  }

  /** 附錄 C §5：依加入順序分配，預算放不下時回傳 null。 */
  private budget(
    session: HostPeerSession,
    catchingUp: boolean,
  ): number | null | "wait" {
    // 新畫質試轉時停止握手中的舊畫質（BUG-012）。
    if (this.transcode.pending) return "wait";
    const sessions = [...this.sessions.values()];
    const rate =
      this.swarm.rate(session, catchingUp) ??
      allocateSessionSeat({
        sessions,
        session,
        catchingUp,
        uploadBps: this.view.uploadBps,
        transcodeBps: this.isBusySource()
          ? (session.currentSource?.bitrate ?? null)
          : this.transcode.bitrate,
        liveMaxBitrate: this.liveBitrate,
      });
    if (rate === null) return null;
    const overlapping =
      catchingUp &&
      sessions.some(
        (other) =>
          other !== session &&
          other.capable &&
          other.tier !== "live" &&
          other.catchingUp,
      );
    return overlapping ? Math.min(rate, SHARED_CHANNEL_RATE_BPS) : rate;
  }

  private rebalance() {
    if (
      this.applyingRoomTarget ||
      this.rebalancing ||
      !this.transcode.source ||
      this.isBusySource()
    )
      return;
    this.rebalancing = true;
    try {
      for (const session of this.sessions.values()) session.recheckRelay();
      for (const session of this.sessions.values()) session.applyBudget();
      this.transcode.noteAllocated();
    } finally {
      this.rebalancing = false;
    }
  }

  private addLink(link: HostPeerLink) {
    ptLog("host link", link.memberId, !!this.model, this.view.sourceIssue);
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
    const preferred = this.transcode.source;
    if (preferred || (!this.isBusySource() && !this.transcode.pending))
      session.setSource(preferred, this.liveReason());
    link.closed.addEventListener(
      "abort",
      () => {
        this.sessions.delete(link);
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
    this.fileToken++;
    this.clearPreprocess("destroy");
    this.swarm.disconnected();
    this.swarmRequest = null;
    this.transcode.close();
    this.waitGlue.destroy();
    this.tracker?.destroy();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.syncMeter();
    this.listeners.clear();
  }
}
