import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceModel } from "../host/source-model";
import { stubVideoFrames } from "../transcode/slot-encoder.fixtures";
import {
  PREPROCESS_LIMITS,
  preprocessSource,
  type PreprocessFileHandle,
  type PreprocessStorage,
} from "./index";

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

/** 建立帶有段內 B 幀重排的合成 8K H.264 片源模型（3 段、每段 24 格 = 72 格）。 */
function synthetic8kModel(opts?: {
  segments?: number;
  framesPerSeg?: number;
  withBFrames?: boolean;
  sampleSize?: number;
}): SourceModel {
  const segments = opts?.segments ?? 3;
  const perSeg = opts?.framesPerSeg ?? 24;
  const withBFrames = opts?.withBFrames ?? true;
  const sampleSize = opts?.sampleSize ?? 1024;
  const timescale = 24_000;
  const samples: SourceModel["video"]["samples"] = [];
  const payloads: Uint8Array[] = [];
  const rows: [number, number, number][] = [];
  const videoSlices: { first: number; count: number; bytes: number }[] = [];
  const entries: number[] = [];

  for (let seg = 0; seg < segments; seg++) {
    const first = samples.length;
    entries.push(first);
    // 段內重排：每 4 格一組 [0, 3, 1, 2]（保留首格為 key），測試段內 B 幀集合一致。
    const order: number[] = [];
    for (let i = 0; i < perSeg; i++) order.push(i);
    if (withBFrames) {
      for (let g = 0; g + 3 < perSeg; g += 4) {
        order[g + 1] = g + 3;
        order[g + 2] = g + 1;
        order[g + 3] = g + 2;
      }
    }
    for (let i = 0; i < perSeg; i++) {
      const idx = seg * perSeg + order[i]!;
      samples.push({
        pts: idx * 1001,
        dts: (seg * perSeg + i) * 1001,
        duration: 1001,
        size: sampleSize,
        key: i === 0,
      });
      const buf = new Uint8Array(sampleSize);
      buf[0] = seg;
      buf[1] = order[i]!;
      payloads.push(buf);
    }
    const startSec = (seg * perSeg * 1001) / timescale;
    const endSec = ((seg + 1) * perSeg * 1001) / timescale;
    rows.push([startSec, endSec, 1 | (seg === segments - 1 ? 2 : 0)]);
    videoSlices.push({ first, count: perSeg, bytes: perSeg * sampleSize });
  }

  const totalSec = (segments * perSeg * 1001) / timescale;
  return {
    container: "mp4",
    video: {
      track: 0,
      timescale,
      samples,
      entries,
      frameSeconds: 1001 / timescale,
      frameRate: 24_000 / 1001,
      lastFrameSeconds: ((segments * perSeg - 1) * 1001) / timescale,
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
    plan: {
      rows,
      video: videoSlices,
      audio: null,
    },
    bitrate: Math.round((segments * perSeg * sampleSize * 8) / totalSec),
  };
}

function createMemoryStorage(opts?: {
  quota?: number;
  usage?: number;
  failWriteAt?: number;
  writeError?: Error;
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
      const chunks: Uint8Array[] = [];
      files.set(name, chunks);
      let closed = false;
      return {
        name,
        async write(chunk: Uint8Array) {
          writeCount++;
          if (opts?.failWriteAt && writeCount === opts.failWriteAt) {
            throw (
              opts.writeError ??
              new DOMException("storage full", "QuotaExceededError")
            );
          }
          chunks.push(chunk.slice());
        },
        async close() {
          closed = true;
        },
        async abort() {
          closed = true;
        },
        async getBlob() {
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

function createFakePipeline(opts?: {
  encoderSupported?: boolean;
  /** 模擬編碼器少吐一格（一致性檢查格數不符）。 */
  dropLastEncoded?: boolean;
  /** 模擬輸出 PTS 跨段錯置（一致性檢查段內 PTS 集合不符）。 */
  swapAcrossSegments?: boolean;
  /** 每張送入編碼器前先等一個 tick，用以量測並驗證背壓上限。 */
  slowEncode?: boolean;
  /** 每次 decode 回傳多張未排空的影格前等待，驗證 decodeQueueSize 上限。 */
  decodeDelayTicks?: number;
  /** 第 N 格時觸發外部回呼（例如取消）。 */
  onEncodeIndex?: (index: number) => void;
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
    private dpb: { timestamp: number; duration: number; byte0: number }[] = [];
    constructor(
      private readonly init: {
        output: (frame: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoDecoderConfig) {
      return {
        supported: config.hardwareAcceleration === "prefer-software",
      };
    }
    configure(config: VideoDecoderConfig) {
      stats.decoderConfigs.push(config);
      this.state = "configured";
    }
    decode(chunk: { timestamp: number; duration: number; data: Uint8Array }) {
      this.decodeQueueSize++;
      stats.maxDecodeQueue = Math.max(
        stats.maxDecodeQueue,
        this.decodeQueueSize,
      );
      this.dpb.push({
        timestamp: chunk.timestamp,
        duration: chunk.duration,
        byte0: chunk.data[0] ?? 0,
      });
      const emit = () => {
        if (this.state === "closed") return;
        this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
        this.ondequeue?.();
        // 以呈現順序重排（維持最多 4 格 DPB，遇到足夠格數就吐出最小 PTS）。
        if (this.dpb.length > 4) this.bump(4);
      };
      if (opts?.decodeDelayTicks) {
        setTimeout(emit, opts.decodeDelayTicks);
      } else {
        queueMicrotask(emit);
      }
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
      // 等排隊中的 decode 都完成。
      while (this.decodeQueueSize > 0 && this.state !== "closed") {
        await new Promise((r) => setTimeout(r, 1));
      }
      this.bump(0);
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
      const item = {
        timestamp: frame.timestamp,
        duration: frame.duration,
        key: Boolean(options.keyFrame),
        index: idx,
      };
      this.buffered.push(item);
      const finish = () => {
        if (this.state === "closed") return;
        const cur = this.buffered.shift();
        this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
        this.ondequeue?.();
        if (!cur) return;
        this.emitChunk(cur);
      };
      if (opts?.slowEncode) {
        setTimeout(finish, 2);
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
      if (opts?.dropLastEncoded && cur.index === 71) return;
      let ts = cur.timestamp;
      if (opts?.swapAcrossSegments) {
        // 把第 23 格（段 0 尾）與第 24 格（段 1 首）時間戳互換，破壞段內 PTS 集合。
        if (cur.index === 23) ts = Math.round(((24 * 1001) / 24_000) * 1e6);
        else if (cur.index === 24)
          ts = Math.round(((23 * 1001) / 24_000) * 1e6);
      }
      const data = new Uint8Array(64);
      data[0] = cur.index & 0xff;
      data[1] = cur.key ? 1 : 0;
      this.init.output(
        {
          byteLength: data.byteLength,
          type: cur.key ? "key" : "delta",
          timestamp: ts,
          duration: cur.duration,
          copyTo: (dst: Uint8Array) => dst.set(data),
        },
        this.first
          ? {
              decoderConfig: {
                codec: "avc1.640033",
                description: Uint8Array.of(1, 0x64, 0x00, 0x33),
              },
            }
          : undefined,
      );
      this.first = false;
    }
    async flush() {
      while (this.buffered.length > 0 && this.state !== "closed") {
        await new Promise((r) => setTimeout(r, 1));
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

describe("preprocessSource 管線與一致性檢查（passthrough-preprocess.md §2、§3、§5–§7）", () => {
  it("段首強制關鍵影格、遵守背壓上限、輸出影像軌 samples/entries/readSlice 正確且沿用片段表", async () => {
    const original = synthetic8kModel({ segments: 3, framesPerSeg: 24 });
    const { storage, files, removed } = createMemoryStorage();
    const pipe = createFakePipeline({ slowEncode: true, decodeDelayTicks: 1 });
    let clock = 0;
    const progresses: number[] = [];

    const result = await preprocessSource(original, {
      onProgress: (p) => progresses.push(p.percent),
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => (clock += 50),
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 1. 段首強制關鍵影格（0, 24, 48），其他格不強制。
    expect(pipe.keyFrameFlags).toHaveLength(72);
    expect(
      pipe.keyFrameFlags.map((k, i) => (k ? i : -1)).filter((i) => i >= 0),
    ).toEqual([0, 24, 48]);

    // 2. 背壓上限（decodeQueue <= 8、encodeQueue <= 8、未關閉影格 <= 32 且結束全釋放）。
    expect(pipe.stats.maxDecodeQueue).toBeLessThanOrEqual(
      PREPROCESS_LIMITS.decodeQueue,
    );
    expect(pipe.stats.maxEncodeQueue).toBeLessThanOrEqual(
      PREPROCESS_LIMITS.encodeQueue,
    );
    expect(pipe.stats.maxLiveFrames).toBeLessThanOrEqual(
      PREPROCESS_LIMITS.pendingFrames,
    );
    expect(pipe.stats.unclosedFrames).toBe(0);

    // 3. 預處理模型與影像軌：samples 為呈現順序（dts = pts）、entries 為關鍵影格索引、plan 與 bitrate 沿用原片。
    const out = result.model;
    expect(out.plan).toBe(original.plan);
    expect(out.bitrate).toBe(original.bitrate);
    expect(out.video.samples).toHaveLength(72);
    expect(out.video.entries).toEqual([0, 24, 48]);
    expect(out.video.entry).toMatchObject({
      kind: "video",
      format: "avc1",
      width: 3840,
      height: 2160,
      color: { primaries: 1, transfer: 1, matrix: 1, fullRange: false },
    });
    expect(out.video.mime).toBe('video/mp4; codecs="avc1.640033"');
    for (let i = 0; i < 72; i++) {
      expect(out.video.samples[i]).toMatchObject({
        pts: i * 1001,
        dts: i * 1001,
        duration: 1001,
        size: 64,
        key: i % 24 === 0,
      });
    }

    // 4. readSlice 依 plan.video 索引正確讀回 OPFS 檔的對應位元組。
    const slice1 = await out.video.readSlice(
      out.plan.video[1]!.first,
      out.plan.video[1]!.count,
    );
    expect(slice1).toHaveLength(24);
    expect(slice1[0]![0]).toBe(24);
    expect(slice1[0]![1]).toBe(1);
    expect(slice1[23]![0]).toBe(47);
    expect(progresses.at(-1)).toBe(100);

    // 5. dispose 刪檔。
    expect(files.size).toBe(1);
    await result.dispose();
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
  });

  it("一致性檢查：輸出格數不符時視為失敗並刪檔", async () => {
    const original = synthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ dropLastEncoded: true });
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=preprocess-consistency");
    expect(files.size).toBe(0);
  });

  it("一致性檢查：片段表段內 PTS 集合不符時視為失敗並刪檔", async () => {
    const original = synthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ swapAcrossSegments: true });
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=preprocess-consistency");
    expect(files.size).toBe(0);
  });

  it("儲存空間不足（< 原片影像 × 1.2）時不開檔並回報 transcode-preprocess-quota", async () => {
    const original = synthetic8kModel({ sampleSize: 10_000 }); // 720,000 B → 需 864,000 B
    const { storage, files } = createMemoryStorage({
      quota: 1_000_000,
      usage: 200_000, // 可用 800,000 < 864,000
    });
    const pipe = createFakePipeline();
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-quota");
    expect(files.size).toBe(0);
  });

  it("OPFS 寫入失敗（QuotaExceededError）時停止並刪檔，回報 transcode-preprocess", async () => {
    const original = synthetic8kModel();
    const { storage, files, removed } = createMemoryStorage({ failWriteAt: 5 });
    const pipe = createFakePipeline();
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=QuotaExceededError");
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
    expect(pipe.stats.unclosedFrames).toBe(0);
  });

  it("硬體編碼器不支援時直接失敗，不退軟體編碼", async () => {
    const original = synthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ encoderSupported: false });
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=unsupported-config");
    expect(pipe.stats.encoderConfigs).toEqual([]);
    expect(files.size).toBe(0);
  });

  it("使用者取消（abort('cancel')）時立即停止、釋放影格、刪檔並回報 transcode-preprocess-cancel", async () => {
    const original = synthetic8kModel();
    const { storage, files, removed } = createMemoryStorage();
    const controller = new AbortController();
    const pipe = createFakePipeline({
      slowEncode: true,
      onEncodeIndex: (idx) => {
        if (idx === 10) controller.abort("cancel");
      },
    });
    const result = await preprocessSource(original, {
      signal: controller.signal,
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
    expect(pipe.stats.unclosedFrames).toBe(0);
  });
});
