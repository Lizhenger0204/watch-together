/**
 * 收看端對一條連線的原片直送協定（附錄 B §4、F §2；docs/specs/passthrough.md §5）。
 *
 * `hello` → 回 `probeResult` → 收到 `config { tier: 'passthrough' }` 與完整 `segtable` 後建 MSE →
 * 開 epoch（先送 `ready`）→ `position` → 依規劃要片段 → 驗證、依序附加 → 同步播放。
 * `config { tier: 'live' }`、`pt-ctl` 關閉、或 5 秒沒有 `state`／`pong` 時改回 `srcObject`（第三層）。
 */
import { ptLog } from "../protocol/debug";
import type { RtcDataChannel, ViewerPeerLink } from "../../transport";
import { ClockSync } from "../sync/clock";
import {
  LEAD_BYTES_DEFAULT,
  LEAD_BYTES_MIN,
  leadSeconds,
  localChunkLimit,
  PASSTHROUGH_VERSION,
} from "../protocol/constants";
import { PieceAssembler } from "../protocol/frame";
import {
  hostMessageSchema,
  parseMessage,
  REPLACEABLE,
  type ConfigMessage,
  type HostMessage,
  type StateMessage,
  type ViewerMessage,
} from "../protocol/messages";
import type { TrackId } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import {
  appendWithQuotaRetry,
  isTypeSupported,
  mediaSourceKind,
  MseSink,
  QuotaError,
} from "./mse-sink";
import { EpochReceiver, type SegInfo } from "./receiver";
import { buildStatus } from "./status";
import { canResumeStreaming } from "./streaming-position";
import { outsideEpoch } from "./epoch-rules";
import { WaitDriver } from "./wait-driver";
import { SyncDriver, type SyncResult } from "./sync-driver";

export type ViewerTier = "pending" | "passthrough" | "live";

const SILENCE_MS = 5_000;
const READY_RETRY_MS = 2_000;
const LOOP_MS = 100;
const STATUS_MS = 250;
const now = () => performance.now();
const clock = () => performance.timeOrigin + performance.now();

async function sha256Hex(data: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class ViewerLinkSession {
  private control: RtcDataChannel | null = null;
  private assemblers = new Map<RtcDataChannel, PieceAssembler>();
  private clockSync = new ClockSync();
  private tier: ViewerTier = "pending";
  private config: ConfigMessage | null = null;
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
  private epoch = 0;
  private reqId = 0;
  private readyTries = 0;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private state: StateMessage | null = null;
  private lastHeard = 0;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatus = 0;
  private leadBytes = LEAD_BYTES_DEFAULT;
  private pendingCtl = new Map<string, ViewerMessage>();
  /** ManagedMediaSource `endstreaming` 後停止要資料（附錄 F §2）。 */
  private streamingOff = false;
  private lastEpochAt = 0;
  private lastDriftMs: number | null = null;
  private wait = new WaitDriver(
    () => this.state,
    () => this.env.selfId(),
    now,
  );
  /** 已結束的 epoch 收到的位元組（換 epoch 時累加）。 */
  private totalReceived = 0;
  private closed = false;

  constructor(
    private readonly link: ViewerPeerLink,
    private readonly env: {
      video(): HTMLVideoElement | null;
      armed(): boolean;
      selfId(): string | null;
      onTier(tier: ViewerTier): void;
      onBlocked(): void;
    },
  ) {
    link.onDataChannel((channel) => this.onChannel(channel));
    link.closed.addEventListener("abort", () => this.destroy(), { once: true });
  }

  private onChannel(channel: RtcDataChannel) {
    ptLog("viewer channel", channel.label, channel.readyState);
    if (channel.label === "pt-ctl") {
      this.control = channel;
      channel.onmessage = (event) => this.onControl(event.data);
      channel.onclose = () => this.goLive("ctl-closed");
      channel.onbufferedamountlow = () => this.flushCtl();
      channel.bufferedAmountLowThreshold = 16 * 1024;
      const hello = () =>
        this.send({
          type: "hello",
          version: PASSTHROUGH_VERSION,
          chunk: localChunkLimit(this.link.sctpMaxMessageSize),
          caps: {
            mse: mediaSourceKind(),
            h264: isTypeSupported('video/mp4; codecs="avc1.42E01E"'),
            platform: navigator.platform.slice(0, 64),
          },
        });
      if (channel.readyState === "open") hello();
      else channel.onopen = hello;
      return;
    }
    if (channel.label === "pt-data") {
      const assembler = new PieceAssembler(64 * 1024, (header) =>
        this.receiver
          ? this.receiver.target(header, (id) => id <= this.reqId)
          : { status: "stale" },
      );
      this.assemblers.set(channel, assembler);
      channel.onmessage = (event) => this.onData(assembler, event.data);
      channel.onclose = () => this.assemblers.delete(channel);
    }
  }

  private send(message: ViewerMessage) {
    const control = this.control;
    if (!control || control.readyState !== "open") return;
    if (REPLACEABLE.has(message.type) && control.bufferedAmount > 16 * 1024) {
      this.pendingCtl.set(message.type, message);
      return;
    }
    control.send(JSON.stringify(message));
  }

  private flushCtl() {
    const pending = [...this.pendingCtl.values()];
    this.pendingCtl.clear();
    for (const m of pending) this.send(m);
  }

  private onControl(raw: unknown) {
    if (this.closed) return;
    const m = parseMessage(hostMessageSchema, raw);
    if (!m) return this.goLive("protocol");
    this.handle(m);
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
    if (m.tier === "live") return this.goLive(m.reason ?? "host");
    if (!m.video) return this.goLive("config");
    this.teardownMedia();
    this.config = m;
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
    this.setTier("passthrough");
    // 5 秒靜默檢查與對時從收到 config 就開始（首幅畫面前斷線也要回到第三層，附錄 F §2）。
    this.startTimers();
    this.attachVideo();
  }

  /** 播放器換了 `<video>`（或第一次掛上）。 */
  attachVideo() {
    const video = this.env.video();
    if (!video || !this.sink || this.tier !== "passthrough") return;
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
    const epoch = this.epoch;
    this.readyTries = 0;
    this.sendReady(config.config, epoch);
    const sink = this.sink;
    const reset = sink.reset().catch(() => {
      if (this.sink === sink && this.epoch === epoch) this.fail("mse");
    });
    this.resetting = reset;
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
    const current = () =>
      this.sink === sink && this.config === config && this.epoch === m.epoch;
    this.receiver = new EpochReceiver(
      m.epoch,
      m.entry,
      m.until,
      sink.tracks,
      this.rows,
      this.segs,
      this.init,
      this.initAppended,
      {
        now,
        sendReq: (r) =>
          this.send({
            type: "req",
            reqId: r.reqId,
            config: config.config,
            epoch: m.epoch,
            index: r.index,
            track: r.track,
            pieces: r.pieces,
          }),
        sendCancel: (reqId) => this.send({ type: "cancel", reqId }),
        verify: async (data, hash) => (await sha256Hex(data)) === hash,
        append: async (track, index, bytes) => {
          const append = () => {
            if (!current()) throw new Error("stale-append");
            return index === null
              ? sink.setInit(track, bytes)
              : sink.append(track, bytes);
          };
          try {
            await appendWithQuotaRetry(append, () =>
              sink.trim((this.env.video()?.currentTime ?? 0) - 1),
            );
          } catch (error) {
            if (error instanceof QuotaError && current()) this.onQuota();
            throw error;
          }
          if (index === null && current()) {
            this.initTracks.add(track);
            this.initAppended = sink.tracks.every((t) =>
              this.initTracks.has(t),
            );
          }
        },
      },
      () => ++this.reqId,
    );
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

  private entryEpoch = -1;

  private entryReady(
    receiver: EpochReceiver | null,
    sink: MseSink,
    entryTime: number,
  ) {
    if (!receiver) return false;
    if (this.entryEpoch === receiver.epoch) return true;
    if (
      receiver.appendedBytes > 0 &&
      sink.covers(entryTime, entryTime + 0.05)
    ) {
      this.entryEpoch = receiver.epoch;
      return true;
    }
    return false;
  }

  /** 全房等待中（給播放器顯示）。 */
  waitNotice(): "self" | "others" | null {
    return this.tier === "passthrough" ? this.wait.notice() : null;
  }

  /** ManagedMediaSource（附錄 F §2）：endstreaming 時停送新請求；startstreaming 時 E 不在緩衝內就開新 epoch。 */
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

  private onData(assembler: PieceAssembler, raw: unknown) {
    if (!(raw instanceof ArrayBuffer)) return this.goLive("protocol");
    const result = assembler.push(raw);
    if (result.type === "violation")
      return this.goLive(`protocol-${result.reason}`);
    if (result.type !== "piece" || !this.receiver) return;
    const receiver = this.receiver;
    void receiver
      .piece(result.header, result.data as Uint8Array<ArrayBuffer>)
      .then(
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
    if (this.closed || this.tier !== "passthrough" || !this.config) return;
    if (now() - this.lastHeard > SILENCE_MS) return this.goLive("silent");
    const sync = this.sync;
    const sink = this.sink;
    const receiver = this.receiver;
    const config = this.config;
    if (!sync || !sink) return;
    sync.armed = this.env.armed();
    const estimate = this.clockSync.estimate(clock());
    const end = config.end ?? Infinity;
    const entryTime = receiver ? (this.rows[receiver.entry]?.[0] ?? 0) : 0;
    const result = sync.tick({
      state: this.state,
      offset: estimate?.offset ?? null,
      localClock: clock(),
      // 入口資料到齊後在這個 epoch 內一直有效（之後清已播緩衝會裁掉入口段）。
      hasEntryData: this.entryReady(receiver, sink, entryTime),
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
    });
    if (
      receiver &&
      !this.streamingOff &&
      now() - this.lastEpochAt >= 1000 &&
      outsideEpoch(this.rows, receiver, sink, result.waitRange)
    ) {
      void this.newEpoch();
      return;
    }
    if (receiver && !this.streamingOff) {
      if (receiver.reachedEnd) void sink.endOfStream();
      receiver.checkTimeouts();
      const E = result.expected ?? entryTime;
      const started = result.aligned;
      const L = started
        ? Math.min(E, result.display + 3)
        : Math.max(entryTime, E);
      const bitrate = config.bitrate ?? 8_000_000;
      // 狀態機等待的範圍（waitData／跳轉落點）；定位中（尚未對齊）是 [entry, until)。
      // 全房等待名單上的人：急件範圍 [E, min(E + 2 秒, end))（附錄 I §4）。
      const urgent =
        this.wait.urgent(config.end ?? Infinity) ??
        (started
          ? (result.waitRange ?? { from: E, to: E + 0.5 })
          : { from: entryTime, to: Math.max(receiver.until, entryTime + 0.5) });
      receiver.plan({
        aheadBytes: Math.round(sink.aheadSeconds(E) * (bitrate / 8)),
        lead: {
          from: L,
          seconds: leadSeconds(this.leadBytes, bitrate),
          bytes: this.leadBytes,
        },
        urgent,
      });
      if (started)
        void sink.trim(Math.min(this.env.video()?.currentTime ?? 0, E) - 10);
    }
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

  /** 給 member:status 用（ADR 0007 附錄 B §9 第 6 點）：最近的偏差與累計收到的位元組。 */
  stats(): { driftMs: number | null; receivedBytes: number } {
    return {
      driftMs: this.lastDriftMs,
      receivedBytes: this.totalReceived + (this.receiver?.receivedBytes ?? 0),
    };
  }

  private sendStatus(result: SyncResult) {
    this.lastDriftMs = result.driftMs;
    if (!this.config || !this.receiver || !this.sink) return;
    this.send(
      buildStatus({
        config: this.config.config,
        receiver: this.receiver,
        sink: this.sink,
        result,
        armed: this.env.armed(),
        seekId: this.state?.seekId ?? 0,
        readyWaitId: this.wait.readyWaitId,
      }),
    );
  }

  private fail(reason: string) {
    if (this.config)
      this.send({ type: "fail", config: this.config.config, reason });
    this.goLive(reason);
  }

  private setTier(tier: ViewerTier) {
    if (this.tier === tier) return;
    this.tier = tier;
    this.env.onTier(tier);
  }

  /** 第三層：交回 `srcObject`（播放器負責），等房主恢復的 RTP。 */
  private goLive(reason: string) {
    ptLog("viewer live", reason);
    if (this.tier === "live") return;
    this.teardownMedia();
    this.setTier("live");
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
    if (this.loopTimer) clearInterval(this.loopTimer);
    if (this.pingTimer) clearTimeout(this.pingTimer);
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.loopTimer = null;
    this.pingTimer = null;
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.teardownMedia();
  }
}
