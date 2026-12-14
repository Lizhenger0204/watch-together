/**
 * 開播前預處理的 OPFS 暫存管理、空間檢查與跨分頁 Web Locks 保護
 *（docs/specs/passthrough-preprocess.md §2、§5）。
 *
 * - 檔案寫在 `navigator.storage.getDirectory()` 下的 `preprocess/` 目錄，隨機檔名。
 * - 開始前檢查可用空間 ≥ 原片影像位元組 × 1.2。
 * - 開檔後若 `createWritable()` 失敗，立即刪掉半成品並釋放鎖。
 * - 每個檔案使用期間以 Web Locks（`preprocess:<檔名>`）持有獨佔鎖；啟動清理只刪
 *   `ifAvailable: true` 拿得到鎖的殘留檔，不刪其他分頁正在用的檔。
 */
import { TranscodeError } from "../transcode/codec-setup";

export const PREPROCESS_DIR = "preprocess";
export const PREPROCESS_LOCK_PREFIX = "preprocess:";
export const PREPROCESS_QUOTA_FACTOR = 1.2;

export interface PreprocessFileHandle {
  readonly name: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  getBlob(): Promise<Blob>;
  remove(): Promise<void>;
}

export interface PreprocessStorage {
  estimate(): Promise<{ quota?: number; usage?: number }>;
  openFile(name: string): Promise<PreprocessFileHandle>;
  cleanupAll(): Promise<void>;
}

export interface LockManagerLike {
  request<T>(
    name: string,
    optionsOrCallback:
      | { ifAvailable?: boolean; mode?: "exclusive" | "shared" }
      | ((lock: unknown) => Promise<T> | T),
    callback?: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface StorageManagerLike {
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
  getDirectory?: () => Promise<FileSystemDirectoryHandle>;
}

type OpfsDirectory = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  keys?: () => AsyncIterableIterator<string>;
};

export function createPreprocessFileName(): string {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${id}.avc`;
}

async function acquireFileLock(
  locks: LockManagerLike | undefined,
  name: string,
): Promise<() => void> {
  if (!locks || typeof locks.request !== "function") return () => {};
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let settle!: (ok: boolean, error?: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    let done = false;
    settle = (ok, error) => {
      if (done) return;
      done = true;
      if (ok) resolve();
      else reject(error);
    };
  });
  let request: Promise<unknown>;
  try {
    request = locks.request(`${PREPROCESS_LOCK_PREFIX}${name}`, (lock) => {
      if (!lock) {
        settle(false, new TranscodeError("error", "preprocess-storage"));
        return;
      }
      settle(true);
      return held;
    });
  } catch (error) {
    throw error instanceof Error
      ? error
      : new TranscodeError("error", "preprocess-storage");
  }
  void request.then(
    () => settle(false, new TranscodeError("error", "preprocess-storage")),
    (error) => settle(false, error),
  );
  await ready;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

async function listEntryNames(dir: OpfsDirectory): Promise<string[] | null> {
  if (typeof dir.keys === "function") {
    const names: string[] = [];
    for await (const name of dir.keys()) names.push(name);
    return names;
  }
  if (typeof dir.entries === "function") {
    const names: string[] = [];
    for await (const [name] of dir.entries()) names.push(name);
    return names;
  }
  return null;
}

export function browserPreprocessStorage(opts?: {
  storage?: StorageManagerLike;
  locks?: LockManagerLike;
}): PreprocessStorage {
  const storage: StorageManagerLike | undefined =
    opts && "storage" in opts
      ? opts.storage
      : typeof navigator !== "undefined"
        ? navigator.storage
        : undefined;
  const locks: LockManagerLike | undefined =
    opts && "locks" in opts
      ? opts.locks
      : typeof navigator !== "undefined"
        ? (navigator as { locks?: LockManagerLike }).locks
        : undefined;

  return {
    async estimate() {
      if (!storage || typeof storage.estimate !== "function") return {};
      return storage.estimate();
    },
    async openFile(name: string): Promise<PreprocessFileHandle> {
      if (!storage || typeof storage.getDirectory !== "function")
        throw new TranscodeError("error", "preprocess-storage");
      const releaseLock = await acquireFileLock(locks, name);
      let dir: FileSystemDirectoryHandle | null = null;
      let created = false;
      let writable: FileSystemWritableFileStream;
      let handle: FileSystemFileHandle;
      try {
        const root = await storage.getDirectory();
        dir = await root.getDirectoryHandle(PREPROCESS_DIR, { create: true });
        handle = await dir.getFileHandle(name, { create: true });
        created = true;
        writable = await handle.createWritable();
      } catch (error) {
        if (created && dir) {
          await dir.removeEntry(name).catch(() => {});
        }
        releaseLock();
        throw error;
      }
      const parentDir = dir;
      let closed = false;
      let removed = false;
      return {
        name,
        async write(chunk: Uint8Array) {
          const view =
            chunk.buffer instanceof ArrayBuffer &&
            chunk.byteOffset === 0 &&
            chunk.byteLength === chunk.buffer.byteLength
              ? chunk
              : chunk.slice();
          await writable.write(view as BufferSource);
        },
        async close() {
          if (closed) return;
          closed = true;
          await writable.close();
        },
        async abort() {
          if (closed) return;
          closed = true;
          await writable.abort().catch(() => {});
        },
        async getBlob() {
          return handle.getFile();
        },
        async remove() {
          if (removed) return;
          removed = true;
          try {
            if (!closed) {
              closed = true;
              await writable.abort().catch(() => {});
            }
            await parentDir.removeEntry(name).catch(() => {});
          } finally {
            releaseLock();
          }
        },
      };
    },
    async cleanupAll() {
      if (
        !storage ||
        typeof storage.getDirectory !== "function" ||
        !locks ||
        typeof locks.request !== "function"
      )
        return;
      try {
        const root = (await storage.getDirectory()) as OpfsDirectory;
        const dir = (await root.getDirectoryHandle(PREPROCESS_DIR, {
          create: false,
        })) as OpfsDirectory;
        const names = await listEntryNames(dir);
        if (!names) return;
        for (const name of names) {
          await locks
            .request(
              `${PREPROCESS_LOCK_PREFIX}${name}`,
              { ifAvailable: true },
              async (lock) => {
                if (!lock) return;
                await dir.removeEntry(name).catch(() => {});
              },
            )
            .catch(() => {});
        }
      } catch {
        // 目錄不存在或不支援 OPFS 時略過。
      }
    },
  };
}

export type QuotaCheckResult =
  | { ok: true; requiredBytes: number; availableBytes: number | null }
  | { ok: false; requiredBytes: number; availableBytes: number };

/** 開始前檢查可用空間（`quota − usage`）是否至少為原片影像位元組 × 1.2（§5）。 */
export async function checkPreprocessQuota(
  storage: PreprocessStorage,
  videoBytes: number,
): Promise<QuotaCheckResult> {
  const requiredBytes = Math.ceil(videoBytes * PREPROCESS_QUOTA_FACTOR);
  const { quota, usage } = await storage.estimate().catch(() => ({
    quota: undefined,
    usage: undefined,
  }));
  if (typeof quota !== "number" || !Number.isFinite(quota)) {
    return { ok: true, requiredBytes, availableBytes: null };
  }
  const used = typeof usage === "number" && Number.isFinite(usage) ? usage : 0;
  const availableBytes = Math.max(0, quota - used);
  if (availableBytes < requiredBytes) {
    return { ok: false, requiredBytes, availableBytes };
  }
  return { ok: true, requiredBytes, availableBytes };
}

/** 網頁啟動時刪掉 OPFS `preprocess/` 目錄裡未被任何分頁鎖住的殘留檔（§5）。 */
export async function cleanupPreprocessStorage(
  storage: PreprocessStorage = browserPreprocessStorage(),
): Promise<void> {
  await storage.cleanupAll().catch(() => {});
}
