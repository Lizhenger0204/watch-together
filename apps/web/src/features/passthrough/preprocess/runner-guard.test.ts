import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubVideoFrames } from "../transcode/slot-encoder.fixtures";
import { PREPROCESS_LIMITS, preprocessSource } from "./index";
import {
  buildSynthetic8kModel,
  createFakePipeline,
  createMemoryStorage,
} from "./preprocess.fixtures";

beforeEach(stubVideoFrames);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("preprocessSource 一致性、無進展逾時與取消競態（§2–§4、§7）", () => {
  it("一致性規則 1：同段輸出 PTS 非遞增（0, 2002, 1001, 3003）立即失敗並刪檔", async () => {
    const original = buildSynthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ swapFirstTwoPts: true });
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

  it("一致性規則 2：時段首格不是關鍵影格（第 24 格為 delta）立即失敗並刪檔", async () => {
    const original = buildSynthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ forceDeltaAtIndex: 24 });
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

  it("一致性規則 3：編碼器中途變更 decoderConfig（avcC）立即失敗並刪檔", async () => {
    const original = buildSynthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ changeConfigAtIndex: 10 });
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

  it("一致性規則 4：時段格數少於原片同時段樣本數時失敗並刪檔", async () => {
    const original = buildSynthetic8kModel();
    const { storage, files } = createMemoryStorage();
    const pipe = createFakePipeline({ dropOutputIndex: 71 });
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

  it("無進展逾時（10 秒）：解碼器吃掉前 32 格不吐影格時於 10 秒失敗並清理檔案", async () => {
    vi.useFakeTimers();
    const original = buildSynthetic8kModel({ totalFrames: 120, gopSize: 24 });
    const { storage, files, removed } = createMemoryStorage();
    const pipe = createFakePipeline({ swallowDecodedFrames: true });

    const pendingRun = preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => Date.now(),
      },
    });

    // 推進微任務讓前 32 格送完並卡住等待背壓，再推進 10 秒假時鐘觸發逾時。
    await vi.advanceTimersByTimeAsync(PREPROCESS_LIMITS.stallTimeoutMs);
    const result = await pendingRun;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=preprocess-timeout");
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
    expect(pipe.stats.unclosedFrames).toBe(0);
  });

  it("使用者取消（abort('cancel')）立即釋放影格、刪檔並忽略取消後的進度更新", async () => {
    const original = buildSynthetic8kModel();
    const { storage, files, removed } = createMemoryStorage();
    const controller = new AbortController();
    let progressAfterCancel = false;
    const pipe = createFakePipeline({
      backpressureMode: true,
      onEncodeIndex: (idx) => {
        if (idx === 10) controller.abort("cancel");
      },
    });
    const result = await preprocessSource(original, {
      signal: controller.signal,
      onProgress: () => {
        if (controller.signal.aborted) progressAfterCancel = true;
      },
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
    expect(progressAfterCancel).toBe(false);
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
    expect(pipe.stats.unclosedFrames).toBe(0);
  });

  it("取消競態：取消後遲到的探測回不支援，仍固定回報 transcode-preprocess-cancel", async () => {
    const original = buildSynthetic8kModel();
    const gate = deferred<void>();
    const { storage, files } = createMemoryStorage();
    const controller = new AbortController();
    const pipe = createFakePipeline({
      decoderProbeGate: gate.promise,
      decoderProbeResult: false,
    });
    const run = preprocessSource(original, {
      signal: controller.signal,
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    await Promise.resolve();
    controller.abort("cancel");
    gate.resolve();
    const result = await run;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    expect(files.size).toBe(0);
  });

  it("取消競態：取消後遲到的開檔拋錯，仍固定回報 transcode-preprocess-cancel", async () => {
    const original = buildSynthetic8kModel();
    const gate = deferred<void>();
    const { storage, files } = createMemoryStorage({
      openGate: gate.promise,
      openError: new DOMException("quota", "QuotaExceededError"),
    });
    const controller = new AbortController();
    const pipe = createFakePipeline();
    const run = preprocessSource(original, {
      signal: controller.signal,
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => 0,
      },
    });
    // 等待探測完成、進入 openFile 等待閘門。
    await vi.waitFor(() => expect(files.size).toBe(0));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    controller.abort("cancel");
    gate.resolve();
    const result = await run;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    expect(files.size).toBe(0);
  });
});
