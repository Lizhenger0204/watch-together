/**
 * 房主端原片直送引擎：把傳輸層的 link、片源與房主 `<video>` 接起來（docs/specs/passthrough.md）。
 *
 * 房間層在「原片直送（實驗）」開啟時，把 `hook` 交給 `createHostTransport({ passthrough })`；
 * 關閉時不交（傳輸層行為完全不變）。每次換片配發新的 `config`。
 */
import { sentVideoHeight } from "@project/shared";
import { ptLog } from "../protocol/debug";
import { resolvePassthroughSource } from "../../source/passthrough-source";
import type { HostPassthroughHook, HostPeerLink } from "../../transport";
import { allocateBudget } from "../budget/allocate";
import type { StateMessage } from "../protocol/messages";
import { RoomWaitController } from "../sync/room-wait";
import { SwarmHost } from "../swarm/host";
import type { SwarmHostRequest } from "../swarm/host-pairs";
import type { SignalAck } from "../../../lib/signal";
import {
  TranscodeManager,
  type TranscodeStoreFactory,
} from "../transcode/manager";
import { sourceHeight } from "./config-message";
import { HostWaitGlue } from "./engine-wait";
import { HostStateTracker, type HostStateEnv } from "./host-state";
import { HostPeerSession, type PeerSource } from "./peer-session";
import { SegmentStore } from "./segment-store";
import { openSource } from "./source-model";
import type { RoomTarget } from "./source-quality";

export type MemberTier = "pending" | "passthrough" | "transcode" | "live";

export interface PassthroughHostView {
  /** 片源分析中。 */
  analyzing: boolean;
  /** 片源不能原片直送的原因（全房走第三層）；null = 可以或沒有片源。 */
  sourceIssue: string | null;
  /** 有音軌但不支援，只送影像（ADR D5）。 */
  audioNotice: string | null;
  /** 每位收看者目前的層級（只在房主本機顯示）。 */
  tiers: Readonly<Record<string, MemberTier>>;
  /** 每位收看者改第三層的原因（budget、relay、codec……），只在房主本機顯示。 */
  reasons: Readonly<Record<string, string>>;
  /** 房主選的上傳頻寬（bit/s，ADR 0007 D4：第一版由房主自選）。 */
  uploadBps: number;
  /** 全房等待中的名單（附錄 I）；沒有等待時 null。 */
  waiting: readonly string[] | null;
  /** 經 TURN 的第二、三層收看者 → 送出解析度（如 `1080P`，不明時空字串）；只在房主本機（附錄 H）。 */
  relayed: Readonly<Record<string, string>>;
}

const realEnv = (): HostStateEnv & {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  sleep(ms: number): Promise<void>;
} => ({
  now: () => performance.now(),
  hostClock: () => performance.timeOrigin + performance.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

export class PassthroughHost {
  readonly hook: HostPassthroughHook = {
    onPeerLink: (link) => this.addLink(link),
  };
  private sessions = new Map<HostPeerLink, HostPeerSession>();
  private source: PeerSource | null = null;
  private config = 0;
  private tracker: HostStateTracker | null = null;
  private fileToken = 0;
  private view: PassthroughHostView = {
    analyzing: false,
    sourceIssue: null,
    audioNotice: null,
    tiers: {},
    reasons: {},
    uploadBps: 100e6,
    waiting: null,
    relayed: {},
  };
  private wait = new RoomWaitController();
  private waitTimer: unknown = null;
  private waitGlue: HostWaitGlue;
  /** 第三層的現行 P2P maxBitrate（房間畫質解析後）。 */
  private liveBitrate = 8_000_000;
  /** 第三層的目標高度（null = 原片解析度）。 */
  private liveHeight: number | null = null;
  private roomTarget: RoomTarget | null = null;
  /** 改畫質、改上傳或換片後，允許先前落到第三層的可恢復連線重新選層。 */
  private pendingRetryLive = false;
  private rebalancing = false;
  /** 第二層（ADR 0007 D6）：一種畫質只轉一份。 */
  private transcode: TranscodeManager;
  /** 這個片源上已試過原片並降到第二層的連線：第二層變慢時不回頭再試原片。 */
  private rejectedOriginal = new WeakMap<HostPeerSession, PeerSource>();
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
    private readonly env = realEnv(),
    createTranscodeStore?: TranscodeStoreFactory,
  ) {
    this.waitGlue = new HostWaitGlue({
      tracker: () => this.tracker,
      isWaiting: () => this.view.waiting !== null,
      onManualSkip: () => this.waitGlue.apply(this.wait.skip(this.env.now())),
      onManualSeek: () => this.waitGlue.apply(this.wait.hostSeek()),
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
    this.transcode.onSlow = () => {
      const original = this.source;
      for (const s of this.sessions.values()) {
        if (s.tier !== "transcode") continue;
        // 原本因房間畫質低於片源才走第二層、尚未被原片拒絕者，交給緊接著的 applySource 改試第一層。
        if (original && this.rejectedOriginal.get(s) !== original) continue;
        s.fallback("transcode-slow");
      }
    };
  }

  /** 房間畫質（已解析的編碼目標）；低於片源時先試第二層（D8），變更時讓可恢復的第三層重選。 */
  setRoomTarget(target: RoomTarget) {
    const changed =
      !this.roomTarget ||
      this.roomTarget.targetHeight !== target.targetHeight ||
      this.roomTarget.maxBitrate !== target.maxBitrate ||
      Boolean(this.roomTarget.sourceBitrate) !== Boolean(target.sourceBitrate);
    this.roomTarget = target;
    this.liveBitrate = target.maxBitrate;
    this.liveHeight = target.targetHeight;
    this.refreshRelay();
    if (changed) {
      this.rejectedOriginal = new WeakMap();
      this.pendingRetryLive = true;
    }
    this.transcode.setTarget(target);
    if (!this.transcode.pending) {
      if (changed) this.applySource();
      this.rebalance();
    }
  }

  /**
   * 這位收看者此刻該用哪個來源（passthrough.md §8）：
   * 畫質低於片源時先試第二層；若第二層不可用、試轉失敗／逾時或變慢，改試第一層（原片）。
   */
  private preferred(): PeerSource | null {
    if (this.transcode.required()) {
      if (this.transcode.source) return this.transcode.source;
      if (this.transcode.pending) return null;
      return this.source;
    }
    return this.source;
  }

  /** 等第二層試轉結果的收看者（試轉完成時 setSource，失敗時第三層）。 */
  private awaiting = new Set<HostPeerSession>();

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
    if (!this.waitTimer)
      this.waitTimer = this.env.setInterval(
        () => this.waitGlue.apply(this.wait.tick(this.env.now())),
        1000,
      );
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
    } catch (error) {
      if (token !== this.fileToken) return;
      const reason =
        error instanceof Error
          ? `source-error: ${error.message}`.slice(0, 64)
          : "source-error";
      ptLog("host source error", reason);
      this.source = null;
      this.transcode.setSource(null, null);
      this.update({ analyzing: false, sourceIssue: reason });
      this.applySource();
    }
  }

  private applySource() {
    const transcoded = this.transcode.source;
    if (!this.transcode.pending)
      for (const session of [...this.awaiting]) {
        this.awaiting.delete(session);
        if (transcoded) session.setSource(transcoded);
        else session.fallback("transcode-unavailable");
      }
    const preferred = this.preferred();
    if (!preferred && (this.view.analyzing || this.transcode.pending)) return;
    const retryLive =
      this.pendingRetryLive && !this.view.analyzing && !this.transcode.pending;
    if (retryLive) this.pendingRetryLive = false;
    for (const session of this.sessions.values()) {
      if (this.awaiting.has(session)) continue;
      if (retryLive && session.tier === "live") {
        if (preferred) session.retry(preferred);
        continue;
      }
      const current = session.currentSource;
      if (current?.tier === "transcode") {
        // 第二層的人：重新產生（新 config）時跟著換；第二層不能用時，沒被原片拒絕者改試第一層。
        if (transcoded && current.config !== transcoded.config)
          session.setSource(transcoded);
        else if (!transcoded) {
          const fallback =
            preferred && this.rejectedOriginal.get(session) !== preferred
              ? preferred
              : null;
          if (fallback) session.setSource(fallback);
          else session.fallback("transcode-slow");
        }
        continue;
      }
      if (current !== preferred) session.setSource(preferred);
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

  /** 房主成員列表的「中繼・轉碼／即時轉播 {解析度}」（附錄 H）：路徑判定與原片閘門同一份。 */
  private refreshRelay() {
    const relayed: Record<string, string> = {};
    for (const s of this.sessions.values()) {
      const tier = s.tier;
      if (
        s.link.path() !== "relay" ||
        (tier !== "transcode" && tier !== "live")
      )
        continue;
      const source = tier === "transcode" ? s.currentSource : this.source;
      const height =
        tier === "transcode"
          ? source && sourceHeight(source)
          : sentVideoHeight(
              (source && sourceHeight(source)) ?? 0,
              this.liveHeight,
            );
      relayed[s.link.memberId] = height ? `${height}P` : "";
    }
    const old = this.view.relayed;
    const keys = Object.keys(relayed);
    if (
      keys.length !== Object.keys(old).length ||
      keys.some((k) => old[k] !== relayed[k])
    )
      this.update({ relayed });
  }

  /** 房主在畫質面板選的上傳頻寬；改了就重新選層與分配。 */
  setUploadBps(bps: number) {
    if (!(bps > 0) || bps === this.view.uploadBps) return;
    this.update({ uploadBps: bps });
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
    // 開啟散布且這一群排得出轉送時，依附錄 D §8 配速；否則照附錄 C §5。
    const shared = this.swarm.rate(session, catchingUp);
    if (shared !== undefined) return shared;
    const sessions = [...this.sessions.values()];
    const result = allocateBudget({
      uploadBps: this.view.uploadBps,
      sourceBps: model.bitrate,
      transcodeBps: this.transcode.bitrate,
      liveMaxBitrate: this.liveBitrate,
      viewers: sessions.map((s) => ({
        id: s.link.memberId,
        candidate:
          s.tier === "live" || !s.capable
            ? 3
            : s.currentSource?.tier === "transcode"
              ? 2
              : 1,
        catchingUp: s === session ? catchingUp : s.catchingUp,
        relayed: s.link.path() === "relay",
      })),
    });
    const seat = result.seats[sessions.indexOf(session)];
    const mine = session.currentSource?.tier === "transcode" ? 2 : 1;
    if (seat?.tier === 2 && mine === 1 && session.h264) {
      const current = session.currentSource;
      return current ? this.nextSource(session, current) : null;
    }
    return seat?.tier === mine ? seat.rateBps : null;
  }

  private rebalance() {
    if (this.rebalancing || !this.source || this.view.analyzing) return;
    this.rebalancing = true;
    try {
      for (const session of this.sessions.values()) session.applyBudget();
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
      onTier: (memberId, tier, reason) => {
        this.setTier(memberId, tier, reason);
        if (tier === "live") this.waitGlue.apply(this.wait.remove(memberId));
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
      onStatus: (s, m) => {
        this.swarm.status(s, m);
        const state = this.state();
        this.waitGlue.apply(
          this.wait.status(
            this.env.now(),
            s.link.memberId,
            {
              epoch: m.epoch,
              seekId: m.seekId,
              lagMs: m.lagMs,
              readyWaitId: m.readyWaitId,
            },
            {
              hostPlaying: state?.playing ?? false,
              ended: state?.ended ?? false,
              seekId: state?.seekId ?? 0,
              participant: s.waitParticipant,
            },
          ),
        );
      },
      onNewEpoch: (s, epoch) => {
        this.swarm.newEpoch(s);
        this.wait.newEpoch(s.link.memberId, epoch);
      },
    });
    this.sessions.set(link, session);
    this.setTier(link.memberId, "pending");
    const preferred = this.preferred();
    if (preferred || (!this.view.analyzing && !this.transcode.pending))
      session.setSource(preferred);
    link.closed.addEventListener(
      "abort",
      () => {
        this.sessions.delete(link);
        this.awaiting.delete(session);
        this.swarm.update(session, true);
        this.waitGlue.apply(this.wait.remove(link.memberId));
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
      },
      { once: true },
    );
  }

  /** 房主按「略過並繼續」。 */
  skipWait() {
    this.waitGlue.apply(this.wait.skip(this.env.now()));
  }

  /** 房主按「保持暫停」。 */
  keepPaused() {
    this.waitGlue.apply(this.wait.keepPaused());
  }

  destroy() {
    this.swarm.disconnected();
    this.swarmRequest = null;
    this.transcode.close();
    this.env.clearInterval(this.waitTimer);
    this.waitGlue.destroy();
    this.fileToken++;
    this.tracker?.destroy();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.listeners.clear();
  }
}
