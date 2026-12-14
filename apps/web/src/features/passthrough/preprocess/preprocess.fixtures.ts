import type { SourceModel } from "../host/source-model";
import { planSegments } from "../segment/segtable";
import type { PreprocessFileHandle, PreprocessStorage } from "./index";

/**
 * 建立合成 8K H.264 模型。支援大 GOP（> 2 秒、跨段切在 GOP 中間）與 B 幀重排，
 * 以及 PTS 早於 `rows[0].start` 的前導影格。
 */
export function buildSynthetic8kModel(opts?: {
  totalFrames?: number;
  gopSize?: number;
  withBFrames?: boolean;
  sampleSize?: number;
  leadingEarlyFrames?: number;
}): SourceModel {
  const totalFrames = opts?.totalFrames ?? 72;
  const gopSize = opts?.gopSize ?? 24;
  const withBFrames = opts?.withBFrames ?? true;
  const sampleSize = opts?.sampleSize ?? 1024;
  const leading = opts?.leadingEarlyFrames ?? 0;
  const timescale = 24_000;
  const samples: SourceModel["video"]["samples"] = [];
  const payloads: Uint8Array[] = [];
  const entries: number[] = [];

  for (let i = 0; i < leading; i++) {
    samples.push({
      pts: -(leading - i) * 1001,
      dts: -(leading - i) * 1001,
      duration: 1001,
      size: sampleSize,
      key: i === 0,
    });
    const buf = new Uint8Array(sampleSize);
    buf[0] = 0xff;
    payloads.push(buf);
  }

  for (let gStart = 0; gStart < totalFrames; gStart += gopSize) {
    const gLen = Math.min(gopSize, totalFrames - gStart);
    entries.push(samples.length);
    const order = Array.from({ length: gLen }, (_, i) => i);
    if (withBFrames) {
      for (let g = 0; g + 3 < gLen; g += 4) {
        order[g + 1] = g + 3;
        order[g + 2] = g + 1;
        order[g + 3] = g + 2;
      }
    }
    for (let i = 0; i < gLen; i++) {
      const ptsIdx = gStart + order[i]!;
      samples.push({
        pts: ptsIdx * 1001,
        dts: (gStart + i) * 1001,
        duration: 1001,
        size: sampleSize,
        key: i === 0,
      });
      const buf = new Uint8Array(sampleSize);
      buf[0] = ptsIdx & 0xff;
      buf[1] = (ptsIdx >> 8) & 0xff;
      payloads.push(buf);
    }
  }

  const planned = planSegments({ samples, timescale, entries }, null);
  if (!planned.ok) throw new Error(`planSegments failed: ${planned.reason}`);
  const totalSec = (totalFrames * 1001) / timescale;
  return {
    container: "mp4",
    video: {
      track: 0,
      timescale,
      samples,
      entries,
      frameSeconds: 1001 / timescale,
      frameRate: 24_000 / 1001,
      lastFrameSeconds: ((totalFrames - 1) * 1001) / timescale,
      entry: {
        kind: "video",
        format: "avc1",
        width: 7680,
        height: 4320,
        config: Uint8Array.of(1, 0x4d, 0x40, 0x28),
        color: { primaries: 1, transfer: 1, matrix: 1, fullRange: false },
      },
      mime: 'video/mp4; codecs="avc1.4d4028"',
      readSlice: async (first, count) => payloads.slice(first, first + count),
    },
    audio: null,
    audioNotice: null,
    timeline: {
      interval: { start: 0, end: totalSec },
      offset: 0,
      video: { samples, timescale, entries },
      audio: null,
    },
    plan: planned.plan,
    bitrate: Math.round((totalFrames * sampleSize * 8) / totalSec),
  };
}

export function createMemoryStorage(opts?: {
  quota?: number;
  usage?: number;
  failWriteAt?: number;
  writeError?: Error;
  openGate?: Promise<void>;
  onOpenEntered?: () => void;
  openError?: Error;
  writeGateAt?: number;
  writeGate?: Promise<void>;
  onWriteEntered?: () => void;
  closeGate?: Promise<void>;
  onCloseEntered?: () => void;
  getBlobGate?: Promise<void>;
  onGetBlobEntered?: () => void;
}) {
  const files = new Map<string, Uint8Array[]>();
  const removed: string[] = [];
  let writeCount = 0;

  const storage: PreprocessStorage = {
    async estimate() {
      return {
        quota: opts?.quota ?? 10 * 1024 * 1024 * 1024,
        usage: opts?.usage ?? 0,
      };
    },
    async openFile(name: string): Promise<PreprocessFileHandle> {
      opts?.onOpenEntered?.();
      if (opts?.openGate) await opts.openGate;
      if (opts?.openError) throw opts.openError;
      const chunks: Uint8Array[] = [];
      files.set(name, chunks);
      let closed = false;
      return {
        name,
        async write(chunk: Uint8Array) {
          writeCount++;
          if (opts?.writeGate && (opts.writeGateAt ?? 1) === writeCount) {
            opts.onWriteEntered?.();
            await opts.writeGate;
          }
          if (opts?.failWriteAt && writeCount === opts.failWriteAt) {
            throw (
              opts.writeError ??
              new DOMException("storage full", "QuotaExceededError")
            );
          }
          chunks.push(chunk.slice());
        },
        async close() {
          opts?.onCloseEntered?.();
          if (opts?.closeGate) await opts.closeGate;
          closed = true;
        },
        async abort() {
          closed = true;
        },
        async getBlob() {
          opts?.onGetBlobEntered?.();
          if (opts?.getBlobGate) await opts.getBlobGate;
          if (!closed) throw new Error("not closed");
          return new Blob(chunks as BlobPart[]);
        },
        async remove() {
          files.delete(name);
          removed.push(name);
        },
      };
    },
    async cleanupAll() {
      files.clear();
    },
  };
  return { storage, files, removed };
}

export function createFakePipeline(opts?: {
  encoderSupported?: boolean;
  decoderProbeGate?: Promise<void>;
  onDecoderProbeEntered?: () => void;
  decoderProbeResult?: boolean;
  swallowDecodedFrames?: boolean;
  dropOutputIndex?: number;
  swapFirstTwoPts?: boolean;
  forceDeltaAtIndex?: number;
  changeConfigAtIndex?: number;
  onEncodeIndex?: (index: number) => void;
  backpressureMode?: boolean;
}) {
  const keyFrameFlags: boolean[] = [];
  const stats = {
    maxDecodeQueue: 0,
    maxEncodeQueue: 0,
    unclosedFrames: 0,
    maxLiveFrames: 0,
    encoderConfigs: [] as VideoEncoderConfig[],
    decoderConfigs: [] as VideoDecoderConfig[],
  };
  let liveFrames = 0;
  let encodeCount = 0;

  class FakeDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    ondequeue: (() => void) | null = null;
    private dpb: { timestamp: number; duration: number }[] = [];
    private pendingMicrotasks = 0;
    constructor(
      private readonly init: {
        output: (frame: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoDecoderConfig) {
      opts?.onDecoderProbeEntered?.();
      if (opts?.decoderProbeGate) await opts.decoderProbeGate;
      if (opts?.decoderProbeResult !== undefined)
        return { supported: opts.decoderProbeResult };
      return {
        supported: config.hardwareAcceleration === "prefer-software",
      };
    }
    configure(config: VideoDecoderConfig) {
      stats.decoderConfigs.push(config);
      this.state = "configured";
    }
    decode(chunk: { timestamp: number; duration: number }) {
      this.decodeQueueSize++;
      stats.maxDecodeQueue = Math.max(
        stats.maxDecodeQueue,
        this.decodeQueueSize,
      );
      this.dpb.push({ timestamp: chunk.timestamp, duration: chunk.duration });
      this.pendingMicrotasks++;
      queueMicrotask(() => {
        this.pendingMicrotasks--;
        if (this.state === "closed") return;
        this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
        this.ondequeue?.();
        if (!opts?.swallowDecodedFrames && this.dpb.length > 4) this.bump(4);
      });
    }
    private bump(keep: number) {
      this.dpb.sort((a, b) => a.timestamp - b.timestamp);
      while (this.dpb.length > keep && this.state !== "closed") {
        const item = this.dpb.shift()!;
        liveFrames++;
        stats.unclosedFrames++;
        stats.maxLiveFrames = Math.max(stats.maxLiveFrames, liveFrames);
        let closed = false;
        this.init.output({
          timestamp: item.timestamp,
          duration: item.duration,
          colorSpace: {
            primaries: "bt709",
            transfer: "bt709",
            matrix: "bt709",
            fullRange: false,
          },
          close() {
            if (closed) return;
            closed = true;
            liveFrames--;
            stats.unclosedFrames--;
          },
        });
      }
    }
    async flush() {
      while (this.pendingMicrotasks > 0 && this.state !== "closed") {
        await Promise.resolve();
      }
      if (!opts?.swallowDecodedFrames) this.bump(0);
    }
    close() {
      this.state = "closed";
    }
  }

  class FakeEncoder {
    state = "unconfigured";
    encodeQueueSize = 0;
    ondequeue: (() => void) | null = null;
    private first = true;
    private buffered: {
      timestamp: number;
      duration: number;
      key: boolean;
      index: number;
    }[] = [];
    constructor(
      private readonly init: {
        output: (chunk: unknown, meta?: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoEncoderConfig) {
      return {
        supported:
          (opts?.encoderSupported ?? true) &&
          config.hardwareAcceleration === "prefer-hardware",
      };
    }
    configure(config: VideoEncoderConfig) {
      stats.encoderConfigs.push(config);
      this.state = "configured";
    }
    encode(
      frame: { timestamp: number; duration: number },
      options: VideoEncoderEncodeOptions,
    ) {
      const idx = encodeCount++;
      keyFrameFlags.push(Boolean(options.keyFrame));
      opts?.onEncodeIndex?.(idx);
      if (this.state === "closed") return;
      this.encodeQueueSize++;
      stats.maxEncodeQueue = Math.max(
        stats.maxEncodeQueue,
        this.encodeQueueSize,
      );
      this.buffered.push({
        timestamp: frame.timestamp,
        duration: frame.duration,
        key: Boolean(options.keyFrame),
        index: idx,
      });
      const finish = () => {
        if (this.state === "closed") return;
        const cur = this.buffered.shift();
        this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
        this.ondequeue?.();
        if (!cur) return;
        this.emitChunk(cur);
      };
      if (opts?.backpressureMode) {
        queueMicrotask(() => queueMicrotask(finish));
      } else {
        queueMicrotask(finish);
      }
    }
    private emitChunk(cur: {
      timestamp: number;
      duration: number;
      key: boolean;
      index: number;
    }) {
      if (opts?.dropOutputIndex === cur.index) return;
      let ts = cur.timestamp;
      if (opts?.swapFirstTwoPts) {
        if (cur.index === 1) ts = Math.round(((2 * 1001) / 24_000) * 1e6);
        else if (cur.index === 2) ts = Math.round(((1 * 1001) / 24_000) * 1e6);
      }
      const key = opts?.forceDeltaAtIndex === cur.index ? false : cur.key;
      const data = new Uint8Array(64);
      data[0] = cur.index & 0xff;
      data[1] = key ? 1 : 0;
      const meta = this.first
        ? {
            decoderConfig: {
              codec: "avc1.640033",
              description: Uint8Array.of(1, 0x64, 0x00, 0x33),
              codedWidth: 3840,
              codedHeight: 2160,
            },
          }
        : opts?.changeConfigAtIndex === cur.index
          ? {
              decoderConfig: {
                codec: "avc1.640033",
                description: Uint8Array.of(1, 0x64, 0x00, 0x32),
                codedWidth: 3840,
                codedHeight: 2160,
              },
            }
          : undefined;
      this.init.output(
        {
          byteLength: data.byteLength,
          type: key ? "key" : "delta",
          timestamp: ts,
          duration: cur.duration,
          copyTo: (dst: Uint8Array) => dst.set(data),
        },
        meta,
      );
      this.first = false;
    }
    async flush() {
      while (this.buffered.length > 0 && this.state !== "closed") {
        await Promise.resolve();
      }
    }
    close() {
      this.state = "closed";
    }
  }

  return {
    VideoDecoder: FakeDecoder as unknown as typeof VideoDecoder,
    VideoEncoder: FakeEncoder as unknown as typeof VideoEncoder,
    keyFrameFlags,
    stats,
  };
}
