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

  it("取消競態：進入探測後取消、遲到的探測回不支援，仍固定回報 transcode-preprocess-cancel", async () => {
    const original = buildSynthetic8kModel();
    const entered = deferred<void>();
    const gate = deferred<void>();
    const { storage, files } = createMemoryStorage();
    const controller = new AbortController();
    const pipe = createFakePipeline({
      onDecoderProbeEntered: () => entered.resolve(),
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
    await entered.promise;
    controller.abort("cancel");
    const result = await run;
    gate.resolve();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    expect(files.size).toBe(0);
  });

  it("取消競態：進入開檔後取消、遲到的開檔拋錯，仍固定回報 transcode-preprocess-cancel", async () => {
    const original = buildSynthetic8kModel();
    const entered = deferred<void>();
    const gate = deferred<void>();
    const { storage, files } = createMemoryStorage({
      onOpenEntered: () => entered.resolve(),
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
    await entered.promise;
    controller.abort("cancel");
    const result = await run;
    gate.resolve();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    expect(files.size).toBe(0);
  });

  it("必修 B：readSlice 卡住時於 10 秒無進展逾時結束並刪除暫存檔", async () => {
    vi.useFakeTimers();
    const original = buildSynthetic8kModel();
    const readEntered = deferred<void>();
    const readNever = deferred<Uint8Array[]>();
    original.video.readSlice = () => {
      readEntered.resolve();
      return readNever.promise;
    };
    const { storage, files, removed } = createMemoryStorage();
    const pipe = createFakePipeline();
    const run = preprocessSource(original, {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage,
        now: () => Date.now(),
      },
    });
    await readEntered.promise;
    await vi.advanceTimersByTimeAsync(PREPROCESS_LIMITS.stallTimeoutMs);
    const result = await run;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issue.reason).toBe("transcode-preprocess");
    expect(result.issue.detail).toContain("err=preprocess-timeout");
    expect(files.size).toBe(0);
    expect(removed).toHaveLength(1);
  });

  it("必修 B：write 卡住時於 10 秒逾時或使用者取消都立刻結束並刪檔，不會永久卡住", async () => {
    vi.useFakeTimers();
    // 情境 1：10 秒逾時
    {
      const original = buildSynthetic8kModel();
      const writeEntered = deferred<void>();
      const writeGate = deferred<void>();
      const { storage, files, removed } = createMemoryStorage({
        writeGateAt: 1,
        writeGate: writeGate.promise,
        onWriteEntered: () => writeEntered.resolve(),
      });
      const pipe = createFakePipeline();
      const run = preprocessSource(original, {
        env: {
          VideoDecoder: pipe.VideoDecoder,
          VideoEncoder: pipe.VideoEncoder,
          storage,
          now: () => Date.now(),
        },
      });
      await writeEntered.promise;
      await vi.advanceTimersByTimeAsync(PREPROCESS_LIMITS.stallTimeoutMs);
      const result = await run;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issue.reason).toBe("transcode-preprocess");
        expect(result.issue.detail).toContain("err=preprocess-timeout");
      }
      expect(files.size).toBe(0);
      expect(removed).toHaveLength(1);
    }

    // 情境 2：使用者取消
    {
      const original = buildSynthetic8kModel();
      const writeEntered = deferred<void>();
      const writeGate = deferred<void>();
      const controller = new AbortController();
      const { storage, files, removed } = createMemoryStorage({
        writeGateAt: 1,
        writeGate: writeGate.promise,
        onWriteEntered: () => writeEntered.resolve(),
      });
      const pipe = createFakePipeline();
      const run = preprocessSource(original, {
        signal: controller.signal,
        env: {
          VideoDecoder: pipe.VideoDecoder,
          VideoEncoder: pipe.VideoEncoder,
          storage,
          now: () => Date.now(),
        },
      });
      await writeEntered.promise;
      controller.abort("cancel");
      const result = await run;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issue.reason).toBe("transcode-preprocess-cancel");
      }
      expect(files.size).toBe(0);
      expect(removed).toHaveLength(1);
    }
  });

  it("必修 B：close 或 getBlob 卡住逾時後絕不回報 ok=true，並刪除暫存檔", async () => {
    vi.useFakeTimers();
    for (const stage of ["close", "getBlob"] as const) {
      const original = buildSynthetic8kModel();
      const entered = deferred<void>();
      const gate = deferred<void>();
      const { storage, files, removed } = createMemoryStorage(
        stage === "close"
          ? { closeGate: gate.promise, onCloseEntered: () => entered.resolve() }
          : {
              getBlobGate: gate.promise,
              onGetBlobEntered: () => entered.resolve(),
            },
      );
      const pipe = createFakePipeline();
      const run = preprocessSource(original, {
        env: {
          VideoDecoder: pipe.VideoDecoder,
          VideoEncoder: pipe.VideoEncoder,
          storage,
          now: () => Date.now(),
        },
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(PREPROCESS_LIMITS.stallTimeoutMs);
      // 模擬逾時後遲到完成：仍必須是失敗而非 ok=true。
      gate.resolve();
      const result = await run;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issue.reason).toBe("transcode-preprocess");
        expect(result.issue.detail).toContain("err=preprocess-timeout");
      }
      expect(files.size).toBe(0);
      expect(removed).toHaveLength(1);
    }
  });

  it("防禦性：正常結束或 close 失敗後才到的解碼影格與編碼輸出立刻關閉並忽略", async () => {
    let decOutput!: (frame: { timestamp: number; close(): void }) => void;
    let encOutput!: (
      chunk: {
        type: "key" | "delta";
        timestamp: number;
        byteLength: number;
        copyTo(dest: Uint8Array): void;
      },
      meta?: unknown,
    ) => void;
    const basePipe = createFakePipeline();
    const CaptureDecoder = class extends (basePipe.VideoDecoder as unknown as {
      new (init: {
        output: (frame: { timestamp: number; close(): void }) => void;
        error: (e: unknown) => void;
      }): VideoDecoder;
    }) {
      constructor(init: {
        output: (frame: { timestamp: number; close(): void }) => void;
        error: (e: unknown) => void;
      }) {
        super(init);
        decOutput = init.output;
      }
    } as unknown as typeof VideoDecoder;
    (
      CaptureDecoder as unknown as {
        isConfigSupported: typeof VideoDecoder.isConfigSupported;
      }
    ).isConfigSupported = basePipe.VideoDecoder.isConfigSupported;

    const CaptureEncoder = class extends (basePipe.VideoEncoder as unknown as {
      new (init: {
        output: (chunk: unknown, meta?: unknown) => void;
        error: (e: unknown) => void;
      }): VideoEncoder;
    }) {
      constructor(init: {
        output: (chunk: unknown, meta?: unknown) => void;
        error: (e: unknown) => void;
      }) {
        super(init);
        encOutput = init.output as typeof encOutput;
      }
    } as unknown as typeof VideoEncoder;
    (
      CaptureEncoder as unknown as {
        isConfigSupported: typeof VideoEncoder.isConfigSupported;
      }
    ).isConfigSupported = basePipe.VideoEncoder.isConfigSupported;

    const { storage } = createMemoryStorage();
    let progressAfterDone = false;
    let done = false;
    const result = await preprocessSource(buildSynthetic8kModel(), {
      onProgress: () => {
        if (done) progressAfterDone = true;
      },
      env: {
        VideoDecoder: CaptureDecoder,
        VideoEncoder: CaptureEncoder,
        storage,
        now: () => 0,
      },
    });
    expect(result.ok).toBe(true);
    done = true;

    // 正常完成後才遲到的 VideoFrame 必須立刻被 close()，不可殘留。
    const lateClose = vi.fn();
    decOutput({ timestamp: 9_999_999, close: lateClose });
    expect(lateClose).toHaveBeenCalledTimes(1);

    // 正常完成後才遲到的編碼輸出必須直接忽略，不可觸發額外進度回呼。
    encOutput({
      type: "delta",
      timestamp: 9_999_999,
      byteLength: 4,
      copyTo: () => {},
    });
    expect(progressAfterDone).toBe(false);
    if (result.ok) await result.dispose();
  });
});
