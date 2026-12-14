/**
 * 正式 `browserPreprocessStorage` 搭配 Node 原生 `WritableStream` 與假 OPFS 目錄的整合測試（必修 B）。
 * 驗證卡住的 write／close 在取消或 10 秒逾時下立即結束回報、背景持鎖等底層完成後重試刪檔並解鎖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubVideoFrames } from "../transcode/slot-encoder.fixtures";
import {
  browserPreprocessStorage,
  cleanupPreprocessStorage,
  PREPROCESS_LIMITS,
  PREPROCESS_REMOVE_RETRY_DELAYS_MS,
  preprocessSource,
  type LockManagerLike,
  type StorageManagerLike,
} from "./index";
import {
  buildSynthetic8kModel,
  createFakePipeline,
} from "./preprocess.fixtures";

beforeEach(stubVideoFrames);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 以 Node 原生 `WritableStream` 模擬 OPFS `FileSystemWritableFileStream`：
 * - `writer.abort()` 依 Streams 規範會等待進行中的 `sink.write` 結束；
 * - 寫入串流尚未關閉／中止前，目錄 `removeEntry` 會以 `NoModificationAllowedError` 拒絕刪除。
 */
function createNativeWritableOpfs(opts?: {
  writeGateAt?: number;
  writeGate?: Promise<void>;
  onWriteEntered?: () => void;
  closeGate?: Promise<void>;
  onCloseEntered?: () => void;
  extraBusyRemoveAttempts?: number;
}) {
  const dirFiles = new Map<string, Uint8Array[]>();
  const openFiles = new Set<string>();
  const heldLocks = new Set<string>();
  let writeCount = 0;
  let removeAttempts = 0;
  let busyRemaining = opts?.extraBusyRemoveAttempts ?? 0;
  const lockReleased = deferred<void>();

  const dir = {
    async getFileHandle(name: string) {
      if (!dirFiles.has(name)) dirFiles.set(name, []);
      return {
        async createWritable() {
          openFiles.add(name);
          const chunks = dirFiles.get(name)!;
          const stream = new WritableStream<Uint8Array>({
            async write(chunk) {
              writeCount++;
              if (opts?.writeGate && (opts.writeGateAt ?? 1) === writeCount) {
                opts.onWriteEntered?.();
                await opts.writeGate;
              }
              chunks.push(chunk.slice());
            },
            async close() {
              opts?.onCloseEntered?.();
              if (opts?.closeGate) await opts.closeGate;
              openFiles.delete(name);
            },
            async abort() {
              openFiles.delete(name);
            },
          });
          const writer = stream.getWriter();
          return {
            write: (data: BufferSource) => {
              const bytes =
                data instanceof Uint8Array
                  ? data
                  : ArrayBuffer.isView(data)
                    ? new Uint8Array(
                        data.buffer,
                        data.byteOffset,
                        data.byteLength,
                      )
                    : new Uint8Array(data);
              return writer.write(bytes);
            },
            close: () => writer.close(),
            abort: () => writer.abort(),
          } as unknown as FileSystemWritableFileStream;
        },
        async getFile() {
          return new Blob((dirFiles.get(name) ?? []) as BlobPart[]);
        },
      } as unknown as FileSystemFileHandle;
    },
    async removeEntry(name: string) {
      removeAttempts++;
      if (!dirFiles.has(name)) {
        throw new DOMException("missing", "NotFoundError");
      }
      if (openFiles.has(name)) {
        throw new DOMException("file still open", "NoModificationAllowedError");
      }
      if (busyRemaining > 0) {
        busyRemaining--;
        throw new DOMException("file busy", "NoModificationAllowedError");
      }
      dirFiles.delete(name);
    },
    async *keys() {
      for (const key of dirFiles.keys()) yield key;
    },
  } as unknown as FileSystemDirectoryHandle;

  const storage: StorageManagerLike = {
    async estimate() {
      return { quota: 10 * 1024 * 1024 * 1024, usage: 0 };
    },
    async getDirectory() {
      return {
        async getDirectoryHandle() {
          return dir;
        },
        async removeEntry() {
          dirFiles.clear();
        },
      } as unknown as FileSystemDirectoryHandle;
    },
  };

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
      const callback =
        typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : maybeCallback!;
      if (heldLocks.has(name)) {
        if (options.ifAvailable) return callback(null);
        throw new Error(`unexpected contention for ${name}`);
      }
      heldLocks.add(name);
      try {
        return await callback({ name });
      } finally {
        heldLocks.delete(name);
        if (heldLocks.size === 0) lockReleased.resolve();
      }
    },
  };

  return {
    storage,
    locks,
    dirFiles,
    openFiles,
    heldLocks,
    lockReleased: lockReleased.promise,
    getRemoveAttempts: () => removeAttempts,
  };
}

describe("browserPreprocessStorage + 原生 WritableStream 背景清理與重試（必修 B）", () => {
  it("第一筆 write 卡住時取消：runner 立即回 transcode-preprocess-cancel，放行舊寫入後檔案與鎖皆歸零", async () => {
    const writeEntered = deferred<void>();
    const writeGate = deferred<void>();
    const opfs = createNativeWritableOpfs({
      writeGateAt: 1,
      writeGate: writeGate.promise,
      onWriteEntered: () => writeEntered.resolve(),
    });
    const store = browserPreprocessStorage({
      storage: opfs.storage,
      locks: opfs.locks,
    });
    const pipe = createFakePipeline();
    const controller = new AbortController();

    const run = preprocessSource(buildSynthetic8kModel(), {
      signal: controller.signal,
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage: store,
        now: () => 0,
      },
    });

    await writeEntered.promise;
    controller.abort("cancel");

    // 取消必須立刻返回，絕不可被卡住的 write／writable.abort 擋住。
    const result = await run;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issue.reason).toBe("transcode-preprocess-cancel");
    }
    // 舊寫入尚未結束前，背景清理仍持有獨佔鎖保護半成品檔。
    expect(opfs.dirFiles.size).toBe(1);
    expect(opfs.heldLocks.size).toBe(1);

    // 放行舊寫入後，背景清理依序結束 abort → removeEntry → 釋放鎖。
    writeGate.resolve();
    await opfs.lockReleased;
    expect(opfs.dirFiles.size).toBe(0);
    expect(opfs.heldLocks.size).toBe(0);
  });

  it("第一筆 write 卡住時 10 秒逾時：runner 立即回 preprocess-timeout，放行舊寫入後檔案與鎖皆歸零", async () => {
    vi.useFakeTimers();
    const writeEntered = deferred<void>();
    const writeGate = deferred<void>();
    const opfs = createNativeWritableOpfs({
      writeGateAt: 1,
      writeGate: writeGate.promise,
      onWriteEntered: () => writeEntered.resolve(),
    });
    const store = browserPreprocessStorage({
      storage: opfs.storage,
      locks: opfs.locks,
    });
    const pipe = createFakePipeline();

    const run = preprocessSource(buildSynthetic8kModel(), {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage: store,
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
    expect(opfs.dirFiles.size).toBe(1);
    expect(opfs.heldLocks.size).toBe(1);

    writeGate.resolve();
    await opfs.lockReleased;
    expect(opfs.dirFiles.size).toBe(0);
    expect(opfs.heldLocks.size).toBe(0);
  });

  it("close 卡住逾時且目錄暫時忙碌：持鎖等遲到 close 完成後重試刪檔成功，檔案與鎖歸零", async () => {
    vi.useFakeTimers();
    const closeEntered = deferred<void>();
    const closeGate = deferred<void>();
    const opfs = createNativeWritableOpfs({
      closeGate: closeGate.promise,
      onCloseEntered: () => closeEntered.resolve(),
      extraBusyRemoveAttempts: 2,
    });
    const store = browserPreprocessStorage({
      storage: opfs.storage,
      locks: opfs.locks,
    });
    const pipe = createFakePipeline();

    const run = preprocessSource(buildSynthetic8kModel(), {
      env: {
        VideoDecoder: pipe.VideoDecoder,
        VideoEncoder: pipe.VideoEncoder,
        storage: store,
        now: () => Date.now(),
      },
    });

    await closeEntered.promise;
    await vi.advanceTimersByTimeAsync(PREPROCESS_LIMITS.stallTimeoutMs);

    const result = await run;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issue.reason).toBe("transcode-preprocess");
      expect(result.issue.detail).toContain("err=preprocess-timeout");
    }
    // close 還沒真正完成，背景清理必須還在持鎖等待，不可提前刪檔或解鎖。
    expect(opfs.dirFiles.size).toBe(1);
    expect(opfs.heldLocks.size).toBe(1);
    expect(opfs.getRemoveAttempts()).toBe(0);

    // 放行遲到的 close，再推進重試計時器（前兩次目錄回忙碌，第三次成功）。
    closeGate.resolve();
    await vi.advanceTimersByTimeAsync(
      PREPROCESS_REMOVE_RETRY_DELAYS_MS[0] +
        PREPROCESS_REMOVE_RETRY_DELAYS_MS[1],
    );
    expect(opfs.getRemoveAttempts()).toBe(3);
    expect(opfs.dirFiles.size).toBe(0);
    expect(opfs.heldLocks.size).toBe(0);
  });

  it("刪除重試達上限仍失敗時留 console.warn 紀錄並解鎖，留給下次啟動清理移除", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opfs = createNativeWritableOpfs({
      extraBusyRemoveAttempts: PREPROCESS_REMOVE_RETRY_DELAYS_MS.length + 1,
    });
    const store = browserPreprocessStorage({
      storage: opfs.storage,
      locks: opfs.locks,
    });

    const handle = await store.openFile("stuck.avc");
    await handle.write(Uint8Array.of(1, 2, 3));
    await handle.close();

    const removing = handle.remove();
    const totalDelay = PREPROCESS_REMOVE_RETRY_DELAYS_MS.reduce(
      (a, b) => a + b,
      0,
    );
    await vi.advanceTimersByTimeAsync(totalDelay);
    await removing;

    expect(opfs.getRemoveAttempts()).toBe(
      PREPROCESS_REMOVE_RETRY_DELAYS_MS.length + 1,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        file: "stuck.avc",
        code: "NoModificationAllowedError",
      }),
    );
    expect(opfs.heldLocks.size).toBe(0);
    expect(opfs.dirFiles.size).toBe(1);

    // 下次啟動清理可清掉解鎖後的殘留孤兒檔。
    await cleanupPreprocessStorage(store);
    expect(opfs.dirFiles.size).toBe(0);
  });
});
