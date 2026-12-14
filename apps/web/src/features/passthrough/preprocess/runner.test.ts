import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubVideoFrames } from "../transcode/slot-encoder.fixtures";
import { PREPROCESS_LIMITS, preprocessSource } from "./index";
import {
  buildSynthetic8kModel,
  createFakePipeline,
  createMemoryStorage,
} from "./preprocess.fixtures";

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

describe("preprocessSource 主管線、背壓與時間重對應（passthrough-preprocess.md §2、§3、§7）", () => {
  it("段首強制關鍵影格、守住 8/8/32 背壓上限、輸出影像軌 samples/entries/readSlice 正確", async () => {
    const original = buildSynthetic8kModel({
      totalFrames: 72,
      gopSize: 24,
      withBFrames: true,
    });
    const { storage, files, removed } = createMemoryStorage();
    const pipe = createFakePipeline({ backpressureMode: true });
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

    expect(pipe.keyFrameFlags).toHaveLength(72);
    expect(
      pipe.keyFrameFlags.map((k, i) => (k ? i : -1)).filter((i) => i >= 0),
    ).toEqual([0, 24, 48]);

    expect(pipe.stats.maxDecodeQueue).toBeLessThanOrEqual(8);
    expect(pipe.stats.maxEncodeQueue).toBeLessThanOrEqual(8);
    expect(pipe.stats.maxLiveFrames).toBeLessThanOrEqual(32);
    expect(PREPROCESS_LIMITS).toMatchObject({
      decodeQueue: 8,
      encodeQueue: 8,
      pendingFrames: 32,
    });
    expect(pipe.stats.unclosedFrames).toBe(0);

    const out = result.model;
    expect(out.plan.rows).toBe(original.plan.rows);
    expect(out.plan.audio).toBe(original.plan.audio);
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

    const slice1 = await out.video.readSlice(
      out.plan.video[1]!.first,
      out.plan.video[1]!.count,
    );
    expect(slice1).toHaveLength(24);
    expect(slice1[0]![0]).toBe(24);
    expect(slice1[0]![1]).toBe(1);
    expect(slice1[23]![0]).toBe(47);
    expect(progresses.at(-1)).toBe(100);

    expect(files.size).toBe(1);
    await result.dispose();
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
  });

  it("原片 GOP > 2 秒（在 GOP 中間切段）且有 B 幀與早於起點的影格時，依時間重對應 plan.video 成功", async () => {
    const original = buildSynthetic8kModel({
      totalFrames: 120,
      gopSize: 120,
      withBFrames: true,
      sampleSize: 150_000,
      leadingEarlyFrames: 2,
    });
    expect(original.plan.rows.length).toBeGreaterThan(2);

    const { storage } = createMemoryStorage();
    const pipe = createFakePipeline();
    const result = await preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const out = result.model;
    expect(out.video.samples).toHaveLength(120);
    expect(out.plan.video).toHaveLength(original.plan.rows.length);

    let sum = 0;
    for (let k = 0; k < out.plan.rows.length; k++) {
      const slice = out.plan.video[k]!;
      const startUs = Math.round(out.plan.rows[k]![0] * 1e6);
      const nextUs =
        k + 1 < out.plan.rows.length
          ? Math.round(out.plan.rows[k + 1]![0] * 1e6)
          : Infinity;
      const expectedInOriginal = original.video.samples.filter((s) => {
        const us = Math.round((s.pts / original.video.timescale) * 1e6);
        return us >= startUs && us < nextUs;
      }).length;
      expect(slice.count).toBe(expectedInOriginal);
      expect(slice.first).toBe(sum);
      if (slice.count > 0) {
        expect(out.video.samples[slice.first]!.key).toBe(true);
      }
      sum += slice.count;
    }
    expect(sum).toBe(120);
    await result.dispose();
  });

  it("儲存空間不足（< 原片影像 × 1.2）時不開檔並回報 transcode-preprocess-quota", async () => {
    const original = buildSynthetic8kModel({ sampleSize: 10_000 });
    const { storage, files } = createMemoryStorage({
      quota: 1_000_000,
      usage: 200_000,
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
    const original = buildSynthetic8kModel();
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
    const original = buildSynthetic8kModel();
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
});
