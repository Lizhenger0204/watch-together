/**
 * 收看端對一條連線的 P2P 轉碼協定（附錄 B §4、F §2；docs/specs/passthrough.md §5）。
 * `config { tier: 'live' }`、`pt-ctl` 關閉、或 5 秒沒有 `state`／`pong` 時改回 `srcObject`（第三層）。
 */
import { ptLog } from "../protocol/debug";
import type { RtcDataChannel, ViewerPeerLink } from "../../transport";
import { ClockSync } from "../sync/clock";
import { LEAD_BYTES_DEFAULT, LEAD_BYTES_MIN } from "../protocol/constants";
import {
  type ConfigMessage,
  type HostMessage,
  type StateMessage,
  type ViewerMessage,
} from "../protocol/messages";
import type { TrackId } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import type { ViewerSwarm } from "../swarm/viewer";
import { ViewerControlChannel } from "./control-channel";
import { bindSwarm, createLinkReceiver } from "./link-receiver";
import { stepReceiver, viewerStartBuffer } from "./receiver-step";
import { isTypeSupported, MseSink } from "./mse-sink";
import type { EpochReceiver, SegInfo } from "./receiver";
import { ReceiverDrains } from "./receiver-drains";
import { buildStatus, helloMessage } from "./status";
import { canResumeStreaming } from "./streaming-position";
import {
  effectiveEntryTime,
  entryReady,
  logSync,
  outsideEpoch,
} from "./epoch-rules";
import { WaitDriver } from "./wait-driver";
import { SyncDriver, type SyncResult } from "./sync-driver";

export type ViewerTier = "pending" | "transcode" | "live";

const SILENCE_MS = 5_000;
const READY_RETRY_MS = 2_000;
/** 送出 `fail` 後等房主降層的上限。 */
const FAIL_WAIT_MS = 5_000;
const LOOP_MS = 100;
const STATUS_MS = 250;
const now = () => performance.now();
const clock = () => performance.timeOrigin + performance.now();

export class ViewerLinkSession {
  private control = new ViewerControlChannel();
  private clockSync = new ClockSync();
  private tier: ViewerTier = "pending";
  /** 落到第三層的原因（供收看端顯示，passthrough.md §7）；非第三層時 null。 */
  private liveReason: string | null = null;
  /** 引擎讀 height／videoBitrate 給中繼提示。 */
  config: ConfigMessage | null = null;
  private rows: SegRow[] = [];
  private rowsComplete = false;
  private segs = new Map<number, Map<TrackId, SegInfo>>();
  private init = new Map<TrackId, SegInfo>();
  private initAppended = false;
  private initTracks = new Set<TrackId>();
  private resetting: Promise<void> | null = null;
  private sink: MseSink | null = null;
  private sinkReady = false;
  private sync: SyncDriver | null = null;
  private receiver: EpochReceiver | null = null;
  private readonly drains = new ReceiverDrains();
  private epoch = 0;
  private reqId = 0;
  private readyTries = 0;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private failTimer: ReturnType<typeof setTimeout> | null = null;
  private state: StateMessage | null = null;
  private lastHeard = 0;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatus = 0;
  private leadBytes = LEAD_BYTES_DEFAULT;
  /** ManagedMediaSource `endstreaming` 後停止要資料（附錄 F §2）。 */
  private streamingOff = false;
  private lastEpochAt = 0;
  private epochSeekId: number | null = null;
  private lastDriftMs: number | null = null;
  private lastDiag = "";
  private wait = new WaitDriver(
    () => this.state,
    () => this.env.selfId(),
    now,
  );
  /** 已結束的 epoch 收到的位元組（換 epoch 時累加）。 */
  private totalReceived = 0;
  private closed = false;
  private detachSwarm?: () => void;

  constructor(
    private readonly link: ViewerPeerLink,
    private readonly env: {
      video(): HTMLVideoElement | null;
      armed(): boolean;
      selfId(): string | null;
      onTier(tier: ViewerTier, reason?: string): void;
      onBlocked(): void;
      swarm?: ViewerSwarm;
    },
  ) {
    this.detachSwarm = bindSwarm(env.swarm, {
      send: (m) => this.send(m),
      receiver: () => this.receiver,
      drains: this.drains,
      offset: () => this.clockSync.estimate(clock())?.offset ?? 0,
      rows: () => this.rows,
      segments: () => this.segs,
      maxMessageSize: link.sctpMaxMessageSize,
      chunk: () => this.config?.chunk ?? 0,
      channels: () => this.control.dataChannels(),
      piece: (header, data) => this.deliver(header, data),
    });
    link.onDataChannel((channel) => this.onChannel(channel));
    link.closed.addEventListener("abort", () => this.destroy(), { once: true });
  }

  private onChannel(channel: RtcDataChannel) {
    ptLog("viewer channel", channel.label, channel.readyState);
    if (channel.label === "pt-ctl") {
      this.control.attach(channel, {
        onOpen: () => this.send(helloMessage(this.link.sctpMaxMessageSize)),
        onMessage: (m) => {
          if (this.closed) return;
          this.env.swarm?.onHost(m);
          this.handle(m);
        },
        onInvalid: () => {
          if (!this.closed) this.goLive("protocol");
        },
        onClose: () => this.goLive("ctl-closed"),
      });
      return;
    }
    if (channel.label === "pt-data") {
      this.control.attachData(channel, {
        target: (header) =>
          this.receiver
            ? this.receiver.target(header, (id) => id <= this.reqId)
            : { status: "stale" },
        onProgress: (header) => this.receiver?.progress(header.reqId),
        onDrained: (id) => this.drains.acknowledge(id, "host"),
        onClose: () => {
          if (this.receiver) void this.newEpoch();
          this.drains.close("host");
        },
        onPiece: (header, data) => this.deliver(header, data),
        onViolation: (reason) => this.goLive(reason),
      });
    }
  }

  private send(message: ViewerMessage) {
    this.control.send(message);
  }

  private handle(m: HostMessage) {
    if (m.type !== "state" && m.type !== "pong" && m.type !== "seg")
      ptLog("viewer recv", m.type);
    switch (m.type) {
      case "probe": {
        const video = isTypeSupported(m.video);
        const audio = m.audio ? isTypeSupported(m.audio) : false;
        return this.send({
          type: "probeResult",
          config: m.config,
          video,
          audio,
        });
      }
      case "config":
        return this.onConfig(m);
      case "segtable":
        if (m.config !== this.config?.config) return;
        for (const [i, row] of m.segs.entries()) this.rows[m.first + i] = row;
        if (m.last) this.rowsComplete = true;
        return this.maybeStart();
      case "seg": {
        if (m.config !== this.config?.config) return;
        const map = new Map<TrackId, SegInfo>();
        for (const t of m.tracks)
          map.set(t.track, { size: t.size, pieces: t.pieces });
        this.segs.set(m.index, map);
        return;
      }
      case "position":
        return this.onPosition(m);
      case "state":
        if (m.config !== this.config?.config) return;
        this.state = m;
        this.epochSeekId ??= m.seekId;
        this.heard();
        return;
      case "pong":
        this.clockSync.add(m.t0, m.t1, clock());
        this.heard();
        return;
      case "nack":
        this.receiver?.nack(m.reqId);
        return;
      case "reposition":
        if (m.config === this.config?.config) void this.newEpoch();
        return;
      case "dataSwitch":
        return;
    }
  }

  private heard() {
    this.lastHeard = now();
  }

  private onConfig(m: ConfigMessage) {
    if (m.tier === "pending") {
      this.teardownMedia();
      this.config = null;
      this.tier = "pending";
      this.liveReason = null;
      this.env.onTier("pending", m.reason);
      return;
    }
    if (m.tier === "live") return this.goLive(m.reason ?? "host");
    if (!m.video) return this.goLive("config");
    this.teardownMedia();
    if (this.config?.config !== m.config) this.leadBytes = LEAD_BYTES_DEFAULT;
    this.config = m;
    this.env.swarm?.configure(m.config, m.bitrate ?? 0);
    this.state = null;
    this.rows = [];
    this.rowsComplete = false;
    this.segs.clear();
    this.init.clear();
    this.initAppended = false;
    this.initTracks.clear();
    this.init.set(0, m.video.init);
    if (m.audio) this.init.set(1, m.audio.init);
    this.sink = new MseSink({
      video: m.video.mime,
      audio: m.audio?.mime,
      offset: m.offset ?? 0,
      audioStart: m.audioStart,
      audioEnd: m.audioEnd,
    });
    this.sinkReady = false;
    this.streamingOff = false;
    this.sink.onStreaming = (on) => this.onStreaming(on);
    this.setTier("transcode");
    // 靜默檢查與對時從收到 config 就開始（附錄 F §2）。
    this.startTimers();
    this.attachVideo();
  }

  /** 播放器換了 `<video>`（或第一次掛上）。 */
  attachVideo() {
    const video = this.env.video();
    if (!video || !this.sink || this.tier !== "transcode") return;
    this.sync?.destroy();
    this.sync = new SyncDriver(video);
    this.sync.armed = this.env.armed();
    this.sync.onBlocked = () => this.env.onBlocked();
    this.sync.onWake = () => this.loop();
    this.wait.attach(this.sync, () => this.env.video());

    const sink = this.sink;
    sink.attach(video).then(
      () => {
        if (this.sink !== sink) return;
        this.sinkReady = true;
        this.maybeStart();
      },
      () => {
        if (this.sink === sink) this.fail("mse");
      },
    );
  }

  setArmed(armed: boolean) {
    if (this.sync) this.sync.armed = armed;
    this.loop();
  }

  private maybeStart() {
    if (!this.sinkReady || !this.rowsComplete || this.epoch > 0) return;
    void this.newEpoch();
  }

  private startTimers() {
    if (this.loopTimer) return;
    this.heard();
    this.loopTimer = setInterval(() => this.loop(), LOOP_MS);
    const ping = () => {
      this.send({ type: "ping", t0: clock() });
      this.pingTimer = setTimeout(ping, this.clockSync.nextPingDelay());
    };
    this.clockSync.reset();
    ping();
  }

  /** 開新 epoch（附錄 F §2）：先送 `ready`，再清緩衝；清完才開始要。 */
  private async newEpoch() {
    const config = this.config;
    if (!config || !this.sink) return;
    this.receiver?.cancelAll();
    this.totalReceived += this.receiver?.receivedBytes ?? 0;
    this.receiver = null;
    this.epoch++;
    this.lastEpochAt = now();
    this.epochSeekId = this.state?.seekId ?? null;
    const epoch = this.epoch;
    this.readyTries = 0;
    const sink = this.sink;
    const reset = sink.reset().catch(() => {
      if (this.sink === sink && this.epoch === epoch) this.fail("mse");
    });
    this.resetting = reset;
    this.sendReady(config.config, epoch);
    await reset;
    if (this.resetting === reset) this.resetting = null;
  }

  private sendReady(config: number, epoch: number) {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.send({ type: "ready", config, epoch });
    this.readyTimer = setTimeout(() => {
      if (this.epoch !== epoch || this.receiver) return;
      if (++this.readyTries >= 3) return this.fail("position");
      this.sendReady(config, epoch);
    }, READY_RETRY_MS);
  }

  private onPosition(m: Extract<HostMessage, { type: "position" }>) {
    const config = this.config;
    if (
      !config ||
      m.config !== config.config ||
      m.epoch !== this.epoch ||
      this.receiver
    )
      return;
    // 清除完成後才開始要（附錄 F §2）。
    if (this.resetting) {
      void this.resetting.then(() => this.onPosition(m));
      return;
    }
    if (this.readyTimer) clearTimeout(this.readyTimer);
    const sink = this.sink!;
    this.receiver = createLinkReceiver({
      position: m,
      mediaBps: config.bitrate,
      drains: this.drains,
      closeHostData: () => this.control.closeData(),
      sink,
      rows: this.rows,
      segments: this.segs,
      init: this.init,
      initAppended: this.initAppended,
      isCurrent: () =>
        this.sink === sink && this.config === config && this.epoch === m.epoch,
      nextReqId: () => ++this.reqId,
      send: (message) => this.send(message),
      trimBefore: () => (this.env.video()?.currentTime ?? 0) - 1,
      quota: () => this.onQuota(),
      onInit: (track) => {
        this.initTracks.add(track);
        this.initAppended = sink.tracks.every((t) => this.initTracks.has(t));
      },
      swarm: this.env.swarm,
    });
    this.loop();
  }

  private onQuota() {
    this.leadBytes = Math.max(LEAD_BYTES_MIN, this.leadBytes / 2);
    this.send({
      type: "quota",
      config: this.config!.config,
      epoch: this.epoch,
    });
    void this.newEpoch();
  }

  private entryLatch = { epoch: -1 };

  /** 全房等待中（給播放器顯示）。 */
  waitNotice(): "self" | "others" | null {
    return this.tier === "transcode" ? this.wait.notice() : null;
  }

  /** ManagedMediaSource（附錄 F §2）：startstreaming 時 E 不在緩衝內就開新 epoch。 */
  private onStreaming(on: boolean) {
    if (!this.config) return;
    this.send({ type: "streaming", config: this.config.config, on });
    this.streamingOff = !on;
    if (!on) {
      this.receiver?.cancelPrefetch();
      return;
    }
    const at = clock();
    const offset = this.clockSync.estimate(at)?.offset;
    if (this.receiver && !canResumeStreaming(this.sink, this.state, at, offset))
      void this.newEpoch();
  }

  /** 收齊一塊（房主或鄰居）：本機 MSE 附加失敗就降層，不怪來源。 */
  private deliver(...[header, data]: Parameters<EpochReceiver["piece"]>) {
    const receiver = this.receiver;
    if (!receiver) return;
    void receiver.piece(header, data).then(
      () => {
        if (this.receiver !== receiver) return;
        if (receiver.failed) this.goLive(receiver.failed);
        this.loop();
      },
      () => {
        if (this.receiver === receiver) this.fail("append");
      },
    );
  }

  private loop() {
    if (this.closed || this.tier !== "transcode" || !this.config) return;
    if (now() - this.lastHeard > SILENCE_MS) return this.goLive("silent");
    const sync = this.sync;
    const sink = this.sink;
    const receiver = this.receiver;
    const config = this.config;
    if (!sync || !sink) return;
    sync.armed = this.env.armed();
    const estimate = this.clockSync.estimate(clock());
    const end = config.end ?? Infinity;
    const entryTime = receiver
      ? effectiveEntryTime(this.rows, receiver.entry, config.start)
      : 0;
    const start = viewerStartBuffer(
      this.rows,
      receiver,
      config.bitrate ?? 0,
      this.leadBytes,
      end,
    );
    const result = sync.tick({
      state: this.state,
      offset: estimate?.offset ?? null,
      localClock: clock(),
      hasEntryData: entryReady(this.entryLatch, receiver, sink, entryTime),
      entryTime,
      hasBuffer: (at, seconds) => {
        const to = Math.min(at + seconds, end);
        return receiver?.reachedEnd && at >= end - 0.1
          ? true
          : sink.covers(at, Math.max(to, at + 0.001));
      },
      endReached: receiver?.reachedEnd ?? false,
      end,
      frame: config.frame ?? 1 / 30,
      lastFrame: config.lastFrame ?? end - (config.frame ?? 1 / 30),
      epochKey: `${config.config}:${this.epoch}`,
      startBuffer: start.seconds,
    });
    if (start.blocked(result.waitRange)) return this.fail("quota");
    this.lastDiag = logSync(this.lastDiag, result, this.epoch, now(), {
      t: this.env.video()?.currentTime ?? 0,
      receiver,
      sink,
      entryTime,
    });
    if (
      !this.streamingOff &&
      (this.wait.needsEpoch(receiver, sink) ||
        (receiver &&
          !this.wait.waitingForMe() &&
          now() - this.lastEpochAt >= 1000 &&
          outsideEpoch(this.rows, receiver, sink, {
            ...result,
            seekChanged: (this.state?.seekId ?? null) !== this.epochSeekId,
          })))
    ) {
      void this.newEpoch();
      return;
    }
    if (receiver && !this.streamingOff)
      stepReceiver({
        receiver,
        sink,
        result,
        entryTime,
        end,
        bitrate: config.bitrate ?? 8_000_000,
        leadBytes: this.leadBytes,
        wait: this.wait,
        currentTime: this.env.video()?.currentTime ?? 0,
      });
    this.wait.evaluate({
      config: config.config,
      receiver,
      sink,
      end: config.end ?? Infinity,
      clockValid: estimate !== null,
      sync,
    });
    if (now() - this.lastStatus >= STATUS_MS) {
      this.lastStatus = now();
      this.sendStatus(result);
    }
  }

  /** member:status 用（附錄 B §9）。 */
  stats(): { driftMs: number | null; receivedBytes: number } {
    return {
      driftMs: this.lastDriftMs,
      receivedBytes: this.totalReceived + (this.receiver?.receivedBytes ?? 0),
    };
  }

  private sendStatus(result: SyncResult) {
    this.lastDriftMs = result.driftMs;
    if (!this.config || !this.receiver || !this.sink) return;
    const E = result.expected;
    if (E !== null)
      this.env.swarm?.sample(
        E,
        this.sink.aheadSeconds(E),
        this.receiver.inFlight > 0,
        this.totalReceived + this.receiver.receivedBytes,
      );
    this.send(
      buildStatus({
        config: this.config.config,
        receiver: this.receiver,
        sink: this.sink,
        result,
        armed: this.env.armed(),
        seekId: this.state?.seekId ?? 0,
        readyWaitId: this.wait.readyWaitId,
        grants: this.env.swarm?.progress(),
      }),
    );
  }

  /**
   * 送 `fail` 後先等房主降一層（新的 config 是第二層，或 `config { tier: 'live' }`，附錄 B §4 第 6 步）；
   * 5 秒沒有下文才自己回第三層。
   */
  private fail(reason: string) {
    if (!this.config) return this.goLive(reason);
    this.send({ type: "fail", config: this.config.config, reason });
    this.teardownMedia();
    this.failTimer = setTimeout(() => this.goLive(reason), FAIL_WAIT_MS);
  }

  /** 換 config 時也通知，讓播放器更新「轉碼／即時轉播（原因）」標籤。 */
  private setTier(tier: ViewerTier, reason?: string) {
    const nextReason = tier === "live" ? (reason ?? null) : null;
    if (
      this.tier === tier &&
      tier !== "transcode" &&
      this.liveReason === nextReason
    )
      return;
    this.tier = tier;
    this.liveReason = nextReason;
    this.env.onTier(tier, reason);
  }

  /** 第三層：交回 `srcObject`（播放器負責），等房主恢復的 RTP。 */
  private goLive(reason: string) {
    ptLog("viewer live", reason);
    if (this.tier === "live") {
      if (this.liveReason !== reason) this.setTier("live", reason);
      return;
    }
    this.teardownMedia();
    this.env.swarm?.onHost({ type: "swarmMode", on: false });
    this.setTier("live", reason);
  }

  private teardownMedia() {
    this.receiver?.cancelAll();
    this.receiver = null;
    this.sync?.destroy();
    this.sync = null;
    if (this.sink) {
      const video = this.env.video();
      this.sink.destroy();
      if (video && video.src === this.sink.url) {
        video.removeAttribute("src");
        video.load();
      }
    }
    this.sink = null;
    this.sinkReady = false;
    this.epoch = 0;
    // 新 config 的 epoch 從頭算：舊 epoch 的入口判斷、清除中的 reset 與定位起點都作廢。
    this.entryLatch = { epoch: -1 };
    this.resetting = null;
    this.epochSeekId = null;
    if (this.failTimer) clearTimeout(this.failTimer);
    this.failTimer = null;
    if (this.loopTimer) clearInterval(this.loopTimer);
    if (this.pingTimer) clearTimeout(this.pingTimer);
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.loopTimer = null;
    this.pingTimer = null;
    this.readyTimer = null;
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.teardownMedia();
    this.detachSwarm?.();
  }
}
