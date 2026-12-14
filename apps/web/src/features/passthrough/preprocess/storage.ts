/**
 * 開播前預處理的 OPFS 暫存管理與空間檢查（docs/specs/passthrough-preprocess.md §2、§5）。
 *
 * - 檔案寫在 `navigator.storage.getDirectory()` 下的 `preprocess/` 目錄，隨機檔名。
 * - 開始前檢查可用空間 ≥ 原片影像位元組 × 1.2。
 * - 不保留：取消、失敗、換片、離房、`pagehide` 刪檔；網頁啟動時清掉 `preprocess/` 殘留檔。
 */

import { TranscodeError } from "../transcode/codec-setup";

export const PREPROCESS_DIR = "preprocess";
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

type OpfsDirectory = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
  keys?: () => AsyncIterableIterator<string>;
};

function randomFileName(): string {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${id}.avc`;
}

export function createPreprocessFileName(): string {
  return randomFileName();
}

export function browserPreprocessStorage(): PreprocessStorage {
  const storage =
    typeof navigator !== "undefined" ? navigator.storage : undefined;
  return {
    async estimate() {
      if (!storage || typeof storage.estimate !== "function") return {};
      return storage.estimate();
    },
    async openFile(name: string): Promise<PreprocessFileHandle> {
      if (!storage || typeof storage.getDirectory !== "function")
        throw new TranscodeError("error", "preprocess-storage");
      const root = await storage.getDirectory();
      const dir = await root.getDirectoryHandle(PREPROCESS_DIR, {
        create: true,
      });
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      let closed = false;
      let removed = false;
      return {
        name,
        async write(chunk: Uint8Array) {
          // 複製成獨立 ArrayBuffer（避免 SharedArrayBuffer 型別問題）。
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
          if (!closed) {
            closed = true;
            await writable.abort().catch(() => {});
          }
          await dir.removeEntry(name).catch(() => {});
        },
      };
    },
    async cleanupAll() {
      if (!storage || typeof storage.getDirectory !== "function") return;
      try {
        const root = (await storage.getDirectory()) as OpfsDirectory;
        const dir = (await root.getDirectoryHandle(PREPROCESS_DIR, {
          create: false,
        })) as OpfsDirectory;
        if (typeof dir.keys === "function") {
          const names: string[] = [];
          for await (const name of dir.keys()) names.push(name);
          for (const name of names) {
            await dir.removeEntry(name).catch(() => {});
          }
          return;
        }
        if (typeof dir.entries === "function") {
          const names: string[] = [];
          for await (const [name] of dir.entries()) names.push(name);
          for (const name of names) {
            await dir.removeEntry(name).catch(() => {});
          }
          return;
        }
        await root
          .removeEntry(PREPROCESS_DIR, { recursive: true })
          .catch(() => {});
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

/** 網頁啟動時刪掉 OPFS `preprocess/` 目錄裡上次殘留的暫存檔（§5）。 */
export async function cleanupPreprocessStorage(
  storage: PreprocessStorage = browserPreprocessStorage(),
): Promise<void> {
  await storage.cleanupAll().catch(() => {});
}
