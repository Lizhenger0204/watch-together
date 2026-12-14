import { describe, expect, it } from "vitest";
import type { SourceModel } from "../host/source-model";
import {
  browserPreprocessStorage,
  buildPreprocessEncoderConfig,
  cleanupPreprocessStorage,
  formatPreprocessStatus,
  PREPROCESS_DIR,
  PREPROCESS_ENCODER_CODEC,
  preprocessBitrate,
  preprocessOutputSize,
  probePreprocessDecoder,
  ProgressEstimator,
  shouldPreprocess,
  type LockManagerLike,
  type StorageManagerLike,
} from "./index";

function makeModel(overrides?: {
  format?: "avc1" | "hev1";
  mime?: string;
  width?: number;
  height?: number;
  sampleBytes?: number;
  durationSec?: number;
  frameRate?: number;
  color?: {
    primaries: number;
    transfer: number;
    matrix: number;
    fullRange: boolean;
  };
}): SourceModel {
  const format = overrides?.format ?? "avc1";
  const width = overrides?.width ?? 7680;
  const height = overrides?.height ?? 4320;
  const sampleBytes = overrides?.sampleBytes ?? 100_000;
  const durationSec = overrides?.durationSec ?? 2;
  return {
    container: "mp4",
    video: {
      track: 0,
      timescale: 24_000,
      samples: Array.from({ length: 48 }, (_, i) => ({
        pts: i * 1001,
        dts: i * 1001,
        duration: 1001,
        size: sampleBytes,
        key: i === 0,
      })),
      entries: [0],
      frameSeconds: 1001 / 24_000,
      frameRate: overrides?.frameRate ?? 24_000 / 1001,
      lastFrameSeconds: (47 * 1001) / 24_000,
      entry: {
        kind: "video",
        format,
        width,
        height,
        config: Uint8Array.of(1, 0x4d, 0x40, 0x28),
        ...(overrides?.color ? { color: overrides.color } : {}),
      },
      mime:
        overrides?.mime ??
        (format === "avc1"
          ? 'video/mp4; codecs="avc1.4d4028"'
          : 'video/mp4; codecs="hev1.1.6.L153.B0"'),
      readSlice: async () => [],
    },
    audio: null,
    audioNotice: null,
    timeline: {
      interval: { start: 0, end: durationSec },
      offset: 0,
      video: { samples: [], timescale: 24_000, entries: [0] },
      audio: null,
    },
    plan: {
      rows: [[0, durationSec, 3]],
      video: [{ first: 0, count: 48, bytes: 48 * sampleBytes }],
      audio: null,
    },
    bitrate: Math.round((48 * sampleBytes * 8) / durationSec),
  };
}

/** 模擬 OPFS 目錄與 Web Locks，用來驗證真實 `browserPreprocessStorage` 邏輯。 */
function fakeOpfsAndLocks(opts?: { failCreateWritable?: boolean }) {
  const dirFiles = new Map<string, Uint8Array[]>();
  const heldLocks = new Set<string>();

  const locks: LockManagerLike = {
    async request<T>(
      name: string,
      optionsOrCallback:
        | { ifAvailable?: boolean; mode?: "exclusive" | "shared" }
        | ((lock: unknown) => Promise<T> | T),
      maybeCallback?: (lock: unknown) => Promise<T> | T,
    ): Promise<T> {
      const options =
        typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
      const cb =
        typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : maybeCallback!;
      if (heldLocks.has(name)) {
        if (options.ifAvailable) return await cb(null);
        throw new Error(`lock contention on ${name}`);
      }
      heldLocks.add(name);
      try {
        return await cb({ name });
      } finally {
        heldLocks.delete(name);
      }
    },
  };

  const preprocessDir = {
    async getFileHandle(name: string) {
      if (!dirFiles.has(name)) dirFiles.set(name, []);
      return {
        async createWritable() {
          if (opts?.failCreateWritable) {
            throw new DOMException("quota exceeded", "QuotaExceededError");
          }
          const chunks = dirFiles.get(name)!;
          return {
            async write(data: BufferSource) {
              const view = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
              chunks.push(view.slice());
            },
            async close() {},
            async abort() {},
          };
        },
        async getFile() {
          return new Blob((dirFiles.get(name) ?? []) as BlobPart[]);
        },
      };
    },
    async removeEntry(name: string) {
      dirFiles.delete(name);
    },
    async *keys() {
      for (const key of [...dirFiles.keys()]) yield key;
    },
  };

  const storage: StorageManagerLike = {
    async estimate() {
      return { quota: 1e9, usage: 0 };
    },
    async getDirectory() {
      return {
        async getDirectoryHandle(name: string) {
          if (name !== PREPROCESS_DIR) throw new Error("unexpected dir");
          return preprocessDir;
        },
      } as unknown as FileSystemDirectoryHandle;
    },
  };

  return { storage, locks, dirFiles, heldLocks };
}

describe("shouldPreprocess 觸發條件（passthrough-preprocess.md §1）", () => {
  const probeApi = (hw: boolean, sw: boolean) => {
    const probed: VideoDecoderConfig[] = [];
    return {
      probed,
      VideoDecoder: {
        async isConfigSupported(config: VideoDecoderConfig) {
          probed.push(config);
          if (config.hardwareAcceleration === "prefer-hardware")
            return { supported: hw };
          if (config.hardwareAcceleration === "prefer-software")
            return { supported: sw };
          return { supported: false };
        },
      },
    };
  };

  it("四項條件全部成立時回傳 true，並以片源 codec／description／codedWidth／codedHeight 探測", async () => {
    const model = makeModel();
    const expectedDesc =
      model.video.entry.kind === "video" ? model.video.entry.config : undefined;
    const { VideoDecoder, probed } = probeApi(false, true);
    await expect(
      shouldPreprocess(model, { p2p: true, VideoDecoder }),
    ).resolves.toBe(true);
    expect(probed).toHaveLength(2);
    expect(probed[0]).toMatchObject({
      codec: "avc1.4d4028",
      description: expectedDesc,
      codedWidth: 7680,
      codedHeight: 4320,
      hardwareAcceleration: "prefer-hardware",
    });
    expect(probed[1]).toMatchObject({
      codec: "avc1.4d4028",
      description: expectedDesc,
      codedWidth: 7680,
      codedHeight: 4320,
      hardwareAcceleration: "prefer-software",
    });
  });

  it("條件 1 不成立（非 P2P 模式）時不觸發", async () => {
    const { VideoDecoder, probed } = probeApi(false, true);
    await expect(
      shouldPreprocess(makeModel(), { p2p: false, VideoDecoder }),
    ).resolves.toBe(false);
    expect(probed).toHaveLength(0);
  });

  it("條件 2 不成立（非 H.264，例如 HEVC）時不觸發", async () => {
    const { VideoDecoder, probed } = probeApi(false, true);
    await expect(
      shouldPreprocess(makeModel({ format: "hev1" }), {
        p2p: true,
        VideoDecoder,
      }),
    ).resolves.toBe(false);
    expect(probed).toHaveLength(0);
  });

  it("條件 3 不成立（硬體已支援該片源尺寸）時不觸發", async () => {
    const { VideoDecoder, probed } = probeApi(true, true);
    await expect(
      shouldPreprocess(makeModel(), { p2p: true, VideoDecoder }),
    ).resolves.toBe(false);
    expect(probed).toHaveLength(1);
  });

  it("條件 4 不成立（軟體也不支援）時不觸發", async () => {
    const { VideoDecoder } = probeApi(false, false);
    await expect(
      shouldPreprocess(makeModel(), { p2p: true, VideoDecoder }),
    ).resolves.toBe(false);
  });
});

describe("預處理尺寸、設定、進度估算與 OPFS／Web Locks 保護（§2、§5）", () => {
  it("等比例縮進 3840×2160 且寬高為偶數", () => {
    expect(preprocessOutputSize(7680, 4320)).toEqual({
      width: 3840,
      height: 2160,
    });
    expect(preprocessOutputSize(8192, 4320)).toEqual({
      width: 3840,
      height: 2026,
    });
    expect(preprocessOutputSize(4320, 7680)).toEqual({
      width: 1216,
      height: 2160,
    });
  });

  it("編碼設定只用 prefer-hardware，位元率夾在 8～50 Mbps", () => {
    const low = buildPreprocessEncoderConfig(
      makeModel({ sampleBytes: 1_000, durationSec: 2 }),
    );
    expect(low).toMatchObject({
      codec: PREPROCESS_ENCODER_CODEC,
      width: 3840,
      height: 2160,
      hardwareAcceleration: "prefer-hardware",
      bitrateMode: "variable",
      bitrate: 8_000_000,
      latencyMode: "quality",
      avc: { format: "avc" },
    });
    expect(
      preprocessBitrate(makeModel({ sampleBytes: 500_000, durationSec: 2 })),
    ).toBe(50_000_000);
    expect(
      preprocessBitrate(makeModel({ sampleBytes: 100_000, durationSec: 2 })),
    ).toBe(19_200_000);
  });

  it("probePreprocessDecoder 帶 colorSpace 不被接受時退回不帶 colorSpace", async () => {
    const model = makeModel({
      color: { primaries: 1, transfer: 1, matrix: 1, fullRange: false },
    });
    const calls: VideoDecoderConfig[] = [];
    const cfg = await probePreprocessDecoder(
      {
        async isConfigSupported(c) {
          calls.push(c);
          return { supported: !c.colorSpace };
        },
      },
      model,
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.colorSpace).toBeDefined();
    expect(cfg?.colorSpace).toBeUndefined();
    expect(cfg?.hardwareAcceleration).toBe("prefer-software");
  });

  it("開始 10 秒內只顯示百分比，10 秒後依最近 10 秒速度估算剩餘時間", () => {
    const est = new ProgressEstimator(1000, 0, 3840, 2160);
    const early = est.update(200, 5_000);
    expect(early.progress.percent).toBe(20);
    expect(early.progress.remainingSeconds).toBeNull();
    expect(formatPreprocessStatus(early.progress)).toBe("影片處理中 20%");
    expect(early.milestone).toBe(20);

    const mid = est.update(420, 15_000);
    expect(mid.progress.percent).toBe(42);
    expect(mid.progress.remainingSeconds).toBe(27);
    expect(formatPreprocessStatus(mid.progress)).toBe(
      "影片處理中 42%（約剩 27 秒）",
    );

    expect(
      formatPreprocessStatus({
        percent: 42,
        remainingSeconds: 700,
        width: 3840,
        height: 2160,
      }),
    ).toBe("影片處理中 42%（約剩 12 分鐘）");
  });

  it("開檔後 createWritable 拋 QuotaExceededError 會立即刪掉半成品並釋放鎖", async () => {
    const { storage, locks, dirFiles, heldLocks } = fakeOpfsAndLocks({
      failCreateWritable: true,
    });
    const store = browserPreprocessStorage({ storage, locks });
    await expect(store.openFile("half.avc")).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    expect(dirFiles.size).toBe(0);
    expect(heldLocks.size).toBe(0);
  });

  it("啟動清理只刪未被鎖住的殘留檔，不刪別的分頁正在用的檔", async () => {
    const { storage, locks, dirFiles, heldLocks } = fakeOpfsAndLocks();
    // 放入一個上次分頁當掉遺留的孤兒檔。
    dirFiles.set("orphan.avc", [Uint8Array.of(1, 2, 3)]);
    const tabA = browserPreprocessStorage({ storage, locks });
    const active = await tabA.openFile("active.avc");
    expect(heldLocks.has("preprocess:active.avc")).toBe(true);

    // 另一分頁啟動時執行清理：orphan.avc 應被刪，active.avc 必須保留。
    const tabB = browserPreprocessStorage({ storage, locks });
    await cleanupPreprocessStorage(tabB);
    expect(dirFiles.has("orphan.avc")).toBe(false);
    expect(dirFiles.has("active.avc")).toBe(true);

    // Tab A 關閉移除後，鎖被釋放且檔案清空。
    await active.remove();
    expect(dirFiles.size).toBe(0);
    expect(heldLocks.size).toBe(0);
  });

  it("Web Locks request 被拒絕時不開檔並安全失敗，preprocessSource 回報 transcode-preprocess", async () => {
    const { storage, dirFiles } = fakeOpfsAndLocks();
    const deniedLocks: LockManagerLike = {
      request() {
        return Promise.reject(new DOMException("denied", "SecurityError"));
      },
    };
    const store = browserPreprocessStorage({ storage, locks: deniedLocks });
    await expect(store.openFile("denied.avc")).rejects.toMatchObject({
      name: "SecurityError",
    });
    expect(dirFiles.size).toBe(0);
    const { preprocessSource } = await import("./runner");
    const { buildSynthetic8kModel, createFakePipeline } =
      await import("./preprocess.fixtures");
    const pipe = createFakePipeline();
    const res = await preprocessSource(buildSynthetic8kModel(), {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage: store,
        now: () => 0,
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.issue.reason).toBe("transcode-preprocess");
    expect(dirFiles.size).toBe(0);
  });

  it("缺少 Web Locks API 時寫入端安全失敗不開檔，啟動清理也不刪任何檔案", async () => {
    const { storage, dirFiles } = fakeOpfsAndLocks();
    dirFiles.set("keep.avc", [Uint8Array.of(9, 8, 7)]);
    const store = browserPreprocessStorage({ storage, locks: undefined });

    await expect(store.openFile("no-lock.avc")).rejects.toThrow();
    expect(dirFiles.has("no-lock.avc")).toBe(false);

    const { preprocessSource } = await import("./runner");
    const { buildSynthetic8kModel, createFakePipeline } =
      await import("./preprocess.fixtures");
    const pipe = createFakePipeline();
    const res = await preprocessSource(buildSynthetic8kModel(), {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage: store,
        now: () => 0,
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issue.reason).toBe("transcode-preprocess");
      expect(res.issue.detail).toContain("err=preprocess-storage");
    }
    expect(dirFiles.size).toBe(1);

    await cleanupPreprocessStorage(store);
    expect(dirFiles.has("keep.avc")).toBe(true);
  });
});
