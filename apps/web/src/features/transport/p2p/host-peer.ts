import {
  minBitrateForHeight,
  relayEncodingTarget,
  sentVideoHeight,
  type EncodingTarget,
  type MemberState,
  type SignalData,
} from "@project/shared";
import type { HostTransportOptions } from "../index";
import {
  applyAudioEncoding,
  applyCodecPreferences,
  applyVideoEncoding,
  browserCodecCapabilities,
  browserPeerConnectionFactory,
  isIceConnected,
  loadIceServers,
  mapH264BaselineOffer,
  peerPath,
  PT_CONTROL_LABEL,
  PT_DATA_LABEL,
  restoreH264BaselineAnswer,
  tuneHostAnswerSdp,
  TransportError,
  type RtcPeerConnection,
  type RtcRtpSender,
  type RtcRtpTransceiver,
  type TransportStats,
} from "../common";
import type { HostPeerLink } from "../peer-link";
import { Negotiation, peerError } from "./negotiation";

export type MediaKind = "video" | "audio";
export interface HostSource {
  tracks: Partial<Record<MediaKind, MediaStreamTrack | null>>;
  quality: EncodingTarget;
  /** Safari 模式（streaming.md §2）：H.264 Constrained Baseline 優先。 */
  safariMode: boolean;
}

/** answer SDP 實際寫入的下限（kbps，`withVideoBitrateFloor` 取 `min(下限, 上限)`）。 */
const floorKey = (floor: { minBitrateBps: number; maxBitrateBps: number }) =>
  Math.round(Math.min(floor.minBitrateBps, floor.maxBitrateBps) / 1000);

/** initial：首次 offer（計時從 peer:request 起算）；restart：ICE restart；renegotiate：Safari 模式切換。 */
type OfferKind = "initial" | "restart" | "renegotiate";

interface PeerEvents {
  state: (state: MemberState) => void;
  stats: (stats: TransportStats) => void;
  error: (error: TransportError) => void;
  remove: () => void;
  recoverDataChannels?: () => boolean;
  recoveringDataChannels?: boolean;
}

const ANSWER_TIMEOUT_MS = 15_000;
const DISCONNECTED_GRACE_MS = 5_000;
const MAX_RESTARTS = 3;

export class HostPeer {
  private round: Negotiation;
  private pc?: RtcPeerConnection;
  private senders?: Record<MediaKind, RtcRtpSender>;
  private videoTransceiver?: RtcRtpTransceiver;
  private phase: "preparing" | "waiting" | "applying" | "answered" =
    "preparing";
  private restarts = 0;
  private playing = false;
  private answerTimer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private disconnectDue = false;
  // Serialize SDP and sender operations on this PC. A setParameters transaction
  // must not race another setParameters or a pending description change.
  private pending = Promise.resolve();
  // 每輪協商若有將 H.264 Baseline（4200xx）映射為 Constrained Baseline（42e0xx），
  // 記錄該 video payload type 供對應的 answer 還原（streaming.md §3，T-139）。
  private readonly mappedVideoPt = new WeakMap<Negotiation, string | null>();
  // 每輪 offer 依當時的 Safari 模式排 codec；套用 answer 後若模式已變，再協商一次。
  private readonly offeredSafariMode = new WeakMap<Negotiation, boolean>();
  // 每輪套用 answer 時寫入的保底下限（kbps）；直播中畫質或片源高度改變時再協商一次。
  private readonly appliedFloor = new WeakMap<Negotiation, number>();
  // P2P 轉碼（ADR 0007 附錄 C §5）：第二層的收看者不收 RTP。
  private mediaPaused = false;
  private mediaApplied = true;
  private pauseOp: Promise<void> | null = null;
  private pauseSeq = 0;
  private pauseChain: Promise<void> = Promise.resolve();
  private readonly linkLifetime = new AbortController();
  private readonly pathHandlers = new Set<() => void>();
  private restartingIce = false;
  /** 最近一次確認的路徑是 relay（`unknown` 時沿用）；開P2P 轉碼時影像上限 8 Mbps（附錄 H）。 */
  private relayed = false;

  private path() {
    return this.pc ? peerPath(this.pc, this.restartingIce) : "unknown";
  }

  private notifyPath() {
    const path = this.path();
    const relayed = path === "unknown" ? this.relayed : path === "relay";
    if (relayed !== this.relayed && this.options.passthrough) {
      this.relayed = relayed;
      // 經過 enqueue，與換片、setQuality、restart offer 依序套用，不會互相覆蓋。
      void this.updateMedia("quality").catch(() => {});
    }
    for (const handler of [...this.pathHandlers]) handler();
  }

  constructor(
    private readonly memberId: string,
    private readonly options: HostTransportOptions,
    private readonly source: HostSource,
    private readonly events: PeerEvents,
  ) {
    this.round = this.newRound(true);
  }

  private newRound(singleGathering: boolean) {
    return new Negotiation(
      crypto.randomUUID(),
      this.memberId,
      this.options.signal,
      (error) => this.fail(error),
      singleGathering,
    );
  }

  start() {
    this.armAnswerTimer(this.round);
    this.events.state("connecting");
    if (this.round.active) void this.connect(this.round);
  }

  private async connect(round: Negotiation) {
    try {
      const iceServers = await loadIceServers(this.options, round.signal);
      if (!round.active) return;
      const pc = (
        this.options.createPeerConnection ?? browserPeerConnectionFactory
      )({ iceServers });
      this.pc = pc;
      this.bind(pc, round);
      try {
        const add = (kind: MediaKind) => {
          const transceiver = pc.addTransceiver(
            this.source.tracks[kind] ?? kind,
            { direction: "sendonly" },
          );
          this.applyCodecs(transceiver);
          if (kind === "video") this.videoTransceiver = transceiver;
          return transceiver.sender;
        };
        this.senders = { video: add("video"), audio: add("audio") };
      } catch {
        throw this.trackError();
      }
      // pt-ctl 要在第一次 offer 前建立，SDP 才會帶 m=application（附錄 B §1）。
      if (this.options.passthrough) this.openLink(pc);
      await this.offer(pc, round, "initial");
    } catch (error) {
      if (round.active) this.fail(error);
    }
  }

  private openLink(pc: RtcPeerConnection) {
    const control = pc.createDataChannel(PT_CONTROL_LABEL, { ordered: true });
    const lifetime = this.linkLifetime.signal;
    const isPaused = () => this.mediaPaused;
    const link: HostPeerLink = {
      memberId: this.memberId,
      control,
      recoverDataChannels: this.events.recoverDataChannels,
      recoveringDataChannels: this.events.recoveringDataChannels,
      openData() {
        lifetime.throwIfAborted();
        const channel = pc.createDataChannel(PT_DATA_LABEL, { ordered: true });
        channel.binaryType = "arraybuffer";
        return channel;
      },
      setMediaPaused: (paused) => this.setMediaPaused(paused),
      get mediaPaused() {
        return isPaused();
      },
      get sctpMaxMessageSize() {
        return pc.sctpMaxMessageSize;
      },
      getStats: () => pc.getStats(),
      path: () => this.path(),
      onPathChange: (handler) => {
        if (lifetime.aborted) return () => {};
        this.pathHandlers.add(handler);
        return () => this.pathHandlers.delete(handler);
      },
      closed: lifetime,
    };
    const stopPair = pc.onSelectedCandidatePairChange(() => this.notifyPath());
    lifetime.addEventListener("abort", stopPair, { once: true });
    this.options.passthrough?.onPeerLink(link);
  }

  /**
   * 兩軌在同一次操作裡更新；同一個值的重複呼叫等同一次結果。任一軌失敗時旗標保持新值、
   * 但記為「尚未套用」，下一次以同一個值呼叫會重試（兩軌都會再試）。
   */
  private setMediaPaused(paused: boolean): Promise<void> {
    if (this.linkLifetime.signal.aborted) return Promise.resolve();
    if (this.mediaPaused === paused) {
      if (this.pauseOp) return this.pauseOp;
      if (this.mediaApplied) return Promise.resolve();
    }
    this.mediaPaused = paused;
    this.mediaApplied = false;
    // 每次請求一個序號：只有最新一次請求全部成功才算「已套用」（true → false → true 時，
    // 舊的 true 成功不能蓋過最後一次的失敗）。各次請求依序執行。
    const seq = ++this.pauseSeq;
    const apply = async () => {
      let first: unknown;
      for (const kind of ["video", "audio"] as const) {
        try {
          await this.updateMedia(kind);
        } catch (error) {
          first ??= error;
        }
      }
      if (first) throw first;
      if (seq === this.pauseSeq) this.mediaApplied = true;
    };
    const op = this.pauseChain.then(apply, apply).finally(() => {
      if (this.pauseOp === op) this.pauseOp = null;
    });
    this.pauseChain = op.catch(() => {});
    this.pauseOp = op;
    return op;
  }

  private applyCodecs(transceiver: RtcRtpTransceiver) {
    const capabilities =
      this.options.getCodecCapabilities ?? browserCodecCapabilities;
    applyCodecPreferences(transceiver, capabilities(transceiver.kind), {
      safariMode: this.source.safariMode,
    });
  }

  private bind(pc: RtcPeerConnection, round: Negotiation) {
    round.attach(pc, "send", this.events.stats);
    pc.oniceconnectionstatechange = () => {
      if (round.active) this.observeIce(pc);
    };
    pc.onconnectionstatechange = () => {
      // A DTLS failure with healthy ICE cannot be recovered by an ICE restart.
      if (
        round.active &&
        pc.connectionState === "failed" &&
        isIceConnected(pc)
      ) {
        this.fail(new TransportError("PEER_FAILED", "影音連線失敗"));
      }
    };
  }

  private enqueue(round: Negotiation, operation: () => Promise<void>) {
    const result = this.pending.then(() => {
      if (round.active) return operation();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  private trackError() {
    return new TransportError("TRACK_ERROR", "無法套用影音軌或編碼設定", {
      memberId: this.memberId,
    });
  }

  private async applyMedia(change: MediaKind | "quality", round: Negotiation) {
    const kind = change === "quality" ? "video" : change;
    const sender = this.senders?.[kind];
    if (!sender || !round.active) return;
    // 媒體暫停中：所有更新 track 的路徑都維持 null（附錄 C §5）。
    const track = this.mediaPaused ? null : (this.source.tracks[kind] ?? null);
    try {
      if (change !== "quality" && sender.track !== track) {
        await sender.replaceTrack(track);
        if (!round.active) return;
      }
      if (kind === "audio") {
        await applyAudioEncoding(sender);
      } else {
        await applyVideoEncoding(
          sender,
          this.relayed
            ? relayEncodingTarget(this.source.quality)
            : this.source.quality,
          sender.track?.getSettings().height ?? 0,
          !!this.options.passthrough,
        );
      }
    } catch {
      if (round.active) throw this.trackError();
    }
  }

  async updateMedia(change: MediaKind | "quality") {
    if (!this.senders || !this.round.active) return;
    const round = this.round;
    // A closed PC need not settle an outstanding native operation. Release
    // callers on retirement, but keep actual work on a reused PC serialized.
    let release!: () => void;
    const retired = new Promise<void>((resolve) => {
      release = resolve;
    });
    round.signal.addEventListener("abort", release, { once: true });
    try {
      await Promise.race([
        this.enqueue(round, () => this.applyMedia(change, round)),
        retired,
      ]);
      if (change !== "audio") this.renegotiateIfStale();
    } catch (error) {
      if (!round.active) return;
      const failure = peerError(error, this.memberId);
      this.events.error(failure);
      throw failure;
    } finally {
      round.signal.removeEventListener("abort", release);
    }
  }

  private offer(pc: RtcPeerConnection, round: Negotiation, kind: OfferKind) {
    return this.enqueue(round, async () => {
      // A restart may have cancelled a queued track/quality change on these same senders.
      await this.applyMedia("video", round);
      await this.applyMedia("audio", round);
      if (!round.active) return;
      const safariMode = this.source.safariMode;
      if (this.videoTransceiver) {
        try {
          this.applyCodecs(this.videoTransceiver);
        } catch {
          throw this.trackError();
        }
      }
      this.offeredSafariMode.set(round, safariMode);
      const description = await pc.createOffer(
        kind === "restart" ? { iceRestart: true } : undefined,
      );
      if (!round.active) return;
      const { sdp: wireSdp, mappedPt } = mapH264BaselineOffer(description.sdp);
      this.mappedVideoPt.set(round, mappedPt);
      await round.publish(
        pc,
        description,
        () => {
          this.phase = "waiting";
          if (kind !== "initial") this.armAnswerTimer(round);
        },
        wireSdp,
      );
    });
  }

  receive(data: SignalData) {
    const round = this.round;
    if (!round.active || data.negotiationId !== round.id) return;
    if (data.type === "ice") {
      round.addRemoteIce(data.candidate);
      return;
    }
    const pc = this.pc;
    if (data.type !== "answer" || this.phase !== "waiting" || !pc) return;
    this.phase = "applying";
    clearTimeout(this.answerTimer);
    void this.enqueue(round, async () => {
      const restored = restoreH264BaselineAnswer(
        data.sdp,
        this.mappedVideoPt.get(round) ?? null,
      );
      // 房主本機的頻寬調整（streaming.md §2「頻寬估計」「第三層保底位元率下限」）。
      const floor = this.bitrateFloor();
      const answerSdp = tuneHostAnswerSdp(restored, floor);
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
      if (!round.active) return;
      this.appliedFloor.set(round, floorKey(floor));
      round.remoteDescriptionApplied(answerSdp);
      if (!round.active) return;
      this.phase = "answered";
      // ICE 連通時會補做 Safari 模式的重新協商（renegotiateIfStale）。
      this.observeIce(pc);
    }).catch((error: unknown) => {
      if (round.active) this.fail(error);
    });
  }

  private armAnswerTimer(round: Negotiation) {
    this.answerTimer = setTimeout(() => {
      if (round.active)
        this.fail(new TransportError("PEER_FAILED", "等待收看者回應逾時"));
    }, ANSWER_TIMEOUT_MS);
  }

  private observeIce(pc: RtcPeerConnection) {
    if (isIceConnected(pc)) this.restartingIce = false;
    this.notifyPath();
    if (pc.iceConnectionState !== "disconnected") this.clearDisconnect();
    if (isIceConnected(pc)) {
      this.restarts = 0;
      if (this.phase === "answered" && !this.playing) {
        this.playing = true;
        this.events.state("playing");
      }
      if (this.phase === "answered") this.renegotiateIfStale();
    } else if (pc.iceConnectionState === "failed") {
      this.restart(pc);
    } else if (pc.iceConnectionState === "disconnected") {
      if (this.disconnectDue) this.restart(pc);
      else if (this.disconnectTimer === undefined) {
        // 期限跟著這條 PC 的斷線走，不綁協商代次：Safari 模式的重新協商換代時也照樣到期。
        // 到期時若還在等重新協商的 answer，restart() 先不動，套用 answer 後由 disconnectDue 立刻接手。
        this.disconnectTimer = setTimeout(() => {
          if (pc.iceConnectionState !== "disconnected") return;
          this.disconnectDue = true;
          this.restart(pc);
        }, DISCONNECTED_GRACE_MS);
      }
    }
  }

  /** 第三層保底下限與上限（answer SDP 用）：依當下送出高度；經 TURN 時上限 8 Mbps，下限不超過上限。 */
  private bitrateFloor() {
    const target = this.relayed
      ? relayEncodingTarget(this.source.quality)
      : this.source.quality;
    const sourceHeight = this.senders?.video.track?.getSettings().height ?? 0;
    const sentHeight = sentVideoHeight(sourceHeight, target.targetHeight);
    const minBitrateBps =
      sentHeight > 0 ? minBitrateForHeight(sentHeight) : target.minBitrate;
    return { minBitrateBps, maxBitrateBps: target.maxBitrate };
  }

  /**
   * Safari 模式切換或保底下限改變（換畫質、換片、改走 TURN，streaming.md §2）：在同一條連線、同一組 transceiver 上重新協商，
   * 不 ICE restart、不換 track，也不回報 connecting。還在等 answer 時，套用 answer 後再判斷。
   * ICE 不通時先不協商：ICE restart 的 offer 本來就依當下模式排 codec，ICE 自己恢復時再補。
   */
  renegotiateIfStale() {
    const pc = this.pc;
    const round = this.round;
    if (!pc || !round.active || this.phase !== "answered") return;
    if (!isIceConnected(pc)) return;
    if (
      this.offeredSafariMode.get(round) === this.source.safariMode &&
      this.appliedFloor.get(round) === floorKey(this.bitrateFloor())
    )
      return;
    const next = this.newRound(round.nextGatheringIsUnambiguous);
    round.cancel();
    this.round = next;
    this.phase = "preparing";
    this.bind(pc, next);
    void this.offer(pc, next, "renegotiate").catch((error: unknown) => {
      if (next.active) this.fail(error);
    });
  }

  private restart(pc: RtcPeerConnection) {
    // Never supersede an unanswered offer. Its own deadline still applies.
    if (this.phase !== "answered") return;
    if (this.restarts >= MAX_RESTARTS) {
      this.fail(new TransportError("PEER_FAILED", "ICE 重新連線失敗"));
      return;
    }
    this.restarts++;
    this.clearDisconnect();
    // TURN 閘門：建立 restart offer 的那一刻就關（附錄 H）。
    this.restartingIce = true;
    this.notifyPath();
    const next = this.newRound(this.round.nextGatheringIsUnambiguous);
    this.round.cancel();
    this.round = next;
    this.phase = "preparing";
    this.playing = false;
    this.bind(pc, next);
    this.events.state("connecting");
    void this.offer(pc, next, "restart").catch((error: unknown) => {
      if (next.active) this.fail(error);
    });
  }

  private clearDisconnect() {
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = undefined;
    this.disconnectDue = false;
  }

  private fail(error: unknown) {
    const round = this.round;
    if (!round.active) return;
    this.events.state("failed");
    if (round.active) this.events.error(peerError(error, this.memberId));
    if (round.active) this.events.remove();
  }

  close() {
    this.linkLifetime.abort();
    this.pathHandlers.clear();
    this.round.cancel();
    clearTimeout(this.answerTimer);
    this.clearDisconnect();
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
    }
  }
}
