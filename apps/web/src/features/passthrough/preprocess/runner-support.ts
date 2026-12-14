/**
 * 預處理執行器的環境設定、常數、診斷格式化與取消競態工具（從 `runner.ts` 拆出以維持單檔 20 KB 上限）。
 */
import type { SourceModel } from "../host/source-model";
import { ptLog } from "../protocol/debug";
import { TranscodeError } from "../transcode/codec-setup";
import type { TranscodeIssue } from "../transcode/manager";
import { sourceCodecString } from "./detect";
import { browserPreprocessStorage, type PreprocessStorage } from "./storage";

export const PREPROCESS_LIMITS = {
  decodeQueue: 8,
  encodeQueue: 8,
  pendingFrames: 32,
  writeBacklog: 16,
  readBatch: 64,
  stallTimeoutMs: 10_000,
  progressIntervalMs: 250,
} as const;

export interface PreprocessEnv {
  VideoDecoder: typeof VideoDecoder;
  VideoEncoder: typeof VideoEncoder;
  storage: PreprocessStorage;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export type PreprocessResult =
  | {
      ok: true;
      model: SourceModel;
      width: number;
      height: number;
      dispose: () => Promise<void>;
    }
  | {
      ok: false;
      issue: TranscodeIssue;
    };

export function browserPreprocessEnv(): PreprocessEnv {
  const g = globalThis as Partial<{
    VideoDecoder: typeof VideoDecoder;
    VideoEncoder: typeof VideoEncoder;
  }>;
  if (!g.VideoDecoder) throw new TranscodeError("decoder", "missing-api");
  if (!g.VideoEncoder) throw new TranscodeError("encoder", "missing-api");
  return {
    VideoDecoder: g.VideoDecoder,
    VideoEncoder: g.VideoEncoder,
    storage: browserPreprocessStorage(),
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };
}

export function resolvePreprocessEnv(
  override?: Partial<PreprocessEnv>,
): PreprocessEnv {
  if (override?.VideoDecoder && override?.VideoEncoder) {
    return {
      VideoDecoder: override.VideoDecoder,
      VideoEncoder: override.VideoEncoder,
      storage: override.storage ?? browserPreprocessStorage(),
      now: override.now ?? (() => performance.now()),
      setTimeout: override.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout:
        override.clearTimeout ??
        ((id) => clearTimeout(id as ReturnType<typeof setTimeout>)),
    };
  }
  return { ...browserPreprocessEnv(), ...override };
}

export function formatPreprocessDetail(
  model: SourceModel,
  width: number,
  height: number,
  extra?: string,
): string {
  const codec = sourceCodecString(model) ?? "?";
  const entry = model.video.entry;
  const from = entry.kind === "video" ? `${entry.width}x${entry.height}` : "?";
  const parts = [`${codec} ${from}→${width}x${height}`];
  if (extra) parts.push(extra);
  return parts.join(" ").slice(0, 200);
}

export function failPreprocessIssue(
  reason:
    | "transcode-preprocess"
    | "transcode-preprocess-quota"
    | "transcode-preprocess-cancel",
  detail: string,
): PreprocessResult {
  ptLog("preprocess fail", reason, detail);
  return { ok: false, issue: { reason, detail } };
}

export function mib(bytes: number): number {
  return Math.ceil(bytes / (1024 * 1024));
}

export const ABORTED = Symbol("aborted");
export const STOPPED = Symbol("stopped");

export function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof ABORTED> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.resolve(ABORTED);
  }
  void promise.catch(() => {});
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? ABORTED : value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve(ABORTED);
        else reject(error);
      },
    );
  });
}
