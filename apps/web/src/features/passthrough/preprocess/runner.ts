/**
 * 開播前預處理執行器（docs/specs/passthrough-preprocess.md §2–§6）：
 * 軟體解碼原片 H.264 → 硬體編碼器內部縮成 4K H.264 → 逐 chunk 寫進 OPFS →
 * 一致性檢查通過後組裝成第二層專用的 `SourceModel`。
 */
import {
  fromVideoColorSpace,
  type ColorSpaceLike,
  type VideoColorInfo,
} from "../fmp4/color";
import type { SourceModel } from "../host/source-model";
import { ptLog } from "../protocol/debug";
import { errorCode, TranscodeError } from "../transcode/codec-setup";
import type { TranscodeIssue } from "../transcode/manager";
import {
  buildPreprocessEncoderConfig,
  preprocessFramerate,
  preprocessOutputSize,
  probePreprocessDecoder,
  probePreprocessEncoder,
  sourceCodecString,
  sourceVideoBytes,
} from "./detect";
import { ProgressEstimator, type PreprocessProgress } from "./progress";
import {
  browserPreprocessStorage,
  checkPreprocessQuota,
  createPreprocessFileName,
  type PreprocessFileHandle,
  type PreprocessStorage,
} from "./storage";
import {
  buildPreprocessedModel,
  sampleTimestampUs,
  type PreprocessChunkRecord,
  type PreprocessOutputMeta,
} from "./track";

export const PREPROCESS_LIMITS = {
  decodeQueue: 8,
  encodeQueue: 8,
  pendingFrames: 32,
  writeBacklog: 16,
  readBatch: 64,
  progressIntervalMs: 250,
} as const;

export interface PreprocessEnv {
  VideoDecoder: typeof VideoDecoder;
  VideoEncoder: typeof VideoEncoder;
  storage: PreprocessStorage;
  now(): number;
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

function browserPreprocessEnv(): PreprocessEnv {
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
  };
}

function formatDetail(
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

function failIssue(
  reason:
    | "transcode-preprocess"
    | "transcode-preprocess-quota"
    | "transcode-preprocess-cancel",
  detail: string,
): PreprocessResult {
  ptLog("preprocess fail", reason, detail);
  return { ok: false, issue: { reason, detail } };
}

function mib(bytes: number): number {
  return Math.ceil(bytes / (1024 * 1024));
}

export async function preprocessSource(
  original: SourceModel,
  opts: {
    signal?: AbortSignal;
    onProgress?: (progress: PreprocessProgress) => void;
    env?: Partial<PreprocessEnv>;
  } = {},
): Promise<PreprocessResult> {
  const entry = original.video.entry;
  if (entry.kind !== "video" || original.video.samples.length === 0) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, 0, 0, "err=no-video"),
    );
  }
  const { width, height } = preprocessOutputSize(entry.width, entry.height);
  let env: PreprocessEnv;
  try {
    const base =
      opts.env?.VideoDecoder && opts.env?.VideoEncoder
        ? {
            VideoDecoder: opts.env.VideoDecoder,
            VideoEncoder: opts.env.VideoEncoder,
            storage: opts.env.storage ?? browserPreprocessStorage(),
            now: opts.env.now ?? (() => performance.now()),
          }
        : { ...browserPreprocessEnv(), ...opts.env };
    env = base;
  } catch (error) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  }

  const { signal } = opts;
  const isUserCancel = () => signal?.aborted && signal.reason === "cancel";
  if (signal?.aborted) {
    return failIssue(
      isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
      formatDetail(original, width, height),
    );
  }

  const videoBytes = sourceVideoBytes(original);
  const quota = await checkPreprocessQuota(env.storage, videoBytes);
  if (signal?.aborted) {
    return failIssue(
      isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
      formatDetail(original, width, height),
    );
  }
  if (!quota.ok) {
    return failIssue(
      "transcode-preprocess-quota",
      formatDetail(
        original,
        width,
        height,
        `need=${mib(quota.requiredBytes)}MiB avail=${mib(quota.availableBytes)}MiB`,
      ),
    );
  }

  const decoderConfig = await probePreprocessDecoder(
    env.VideoDecoder,
    original,
  );
  if (!decoderConfig) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, "err=unsupported-config"),
    );
  }
  const encoderConfig = buildPreprocessEncoderConfig(original);
  const encoderOk = await probePreprocessEncoder(
    env.VideoEncoder,
    encoderConfig,
  );
  if (!encoderOk) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, "err=unsupported-config"),
    );
  }
  if (signal?.aborted) {
    return failIssue(
      isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
      formatDetail(original, width, height),
    );
  }

  let file: PreprocessFileHandle;
  try {
    file = await env.storage.openFile(createPreprocessFileName());
  } catch (error) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  }

  const samples = original.video.samples;
  const total = samples.length;
  const timescale = original.video.timescale;
  const sourceFps = preprocessFramerate(original);
  const keyFrameIndices = new Set(original.plan.video.map((s) => s.first));
  const startedAt = env.now();
  const estimator = new ProgressEstimator(total, startedAt, width, height);
  let lastProgressAt = startedAt;
  let lastPercent = -1;

  ptLog(
    "preprocess start",
    `${entry.width}x${entry.height}→${width}x${height}`,
    quota.availableBytes === null
      ? "unknown"
      : `${mib(quota.availableBytes)}MiB`,
  );
  opts.onProgress?.({ percent: 0, remainingSeconds: null, width, height });

  let producerWake: (() => void) | null = null;
  let consumerWake: (() => void) | null = null;
  const wake = () => {
    const p = producerWake;
    producerWake = null;
    p?.();
    const c = consumerWake;
    consumerWake = null;
    c?.();
  };
  const waitProducer = () =>
    new Promise<void>((resolve) => {
      producerWake = resolve;
    });
  const waitConsumer = () =>
    new Promise<void>((resolve) => {
      consumerWake = resolve;
    });

  let fault: unknown = null;
  const setFault = (error: unknown) => {
    fault ??= error;
    wake();
  };

  const pending: VideoFrame[] = [];
  const records: PreprocessChunkRecord[] = [];
  let offset = 0;
  let encodedCount = 0;
  let fed = 0;
  let submitted = 0;
  let allDecoded = false;
  let writeBacklog = 0;
  let writeChain: Promise<void> = Promise.resolve();
  let outputMeta: PreprocessOutputMeta | null = null;
  let sourceFrameColor: VideoColorInfo | null = null;

  let decoder: VideoDecoder | null = null;
  let encoder: VideoEncoder | null = null;
  let succeeded = false;

  const onAbort = () => {
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        // 略過關閉中的例外。
      }
    }
    if (encoder && encoder.state !== "closed") {
      try {
        encoder.close();
      } catch {
        // 略過關閉中的例外。
      }
    }
    wake();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) {
      return failIssue(
        isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
        formatDetail(original, width, height),
      );
    }
    encoder = new env.VideoEncoder({
      output: (chunk, meta) => {
        if (fault || signal?.aborted) return;
        const dc = meta?.decoderConfig;
        if (!outputMeta && dc?.description && dc.codec) {
          outputMeta = {
            codec: dc.codec,
            description: dc.description,
            colorSpace: (dc as { colorSpace?: ColorSpaceLike | null })
              .colorSpace,
          };
        }
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        records.push({
          offset,
          size: buf.byteLength,
          timestampUs: chunk.timestamp,
          key: chunk.type === "key",
        });
        offset += buf.byteLength;
        encodedCount++;

        const now = env.now();
        const { progress, milestone, framesPerSec } = estimator.update(
          encodedCount,
          now,
        );
        if (milestone !== null) {
          const speed = framesPerSec ? framesPerSec / sourceFps : 0;
          ptLog("preprocess progress", `${milestone}%`, `${speed.toFixed(2)}x`);
        }
        if (
          progress.percent !== lastPercent ||
          now - lastProgressAt >= PREPROCESS_LIMITS.progressIntervalMs ||
          encodedCount === total
        ) {
          lastPercent = progress.percent;
          lastProgressAt = now;
          opts.onProgress?.(progress);
        }

        writeBacklog++;
        writeChain = writeChain
          .then(() => {
            if (fault || signal?.aborted) return;
            return file.write(buf);
          })
          .catch(setFault)
          .finally(() => {
            writeBacklog--;
            wake();
          });
      },
      error: setFault,
    });
    decoder = new env.VideoDecoder({
      output: (frame) => {
        if (fault || signal?.aborted) {
          frame.close();
          return;
        }
        pending.push(frame);
        wake();
      },
      error: setFault,
    });
    decoder.ondequeue = wake;
    encoder.ondequeue = wake;

    encoder.configure(encoderConfig);
    decoder.configure(decoderConfig);

    const activeEncoder = encoder;
    const consume = async () => {
      for (;;) {
        while (
          !allDecoded &&
          pending.length === 0 &&
          !fault &&
          !signal?.aborted
        ) {
          await waitConsumer();
        }
        if (fault || signal?.aborted) return;
        if (pending.length === 0 && allDecoded) return;
        while (
          !fault &&
          !signal?.aborted &&
          (activeEncoder.encodeQueueSize >= PREPROCESS_LIMITS.encodeQueue ||
            writeBacklog >= PREPROCESS_LIMITS.writeBacklog)
        ) {
          await waitConsumer();
        }
        if (fault || signal?.aborted) return;
        const frame = pending.shift()!;
        try {
          if (!sourceFrameColor) {
            const color = fromVideoColorSpace(
              (frame as { colorSpace?: ColorSpaceLike | null }).colorSpace,
            );
            if (color) sourceFrameColor = color;
          }
          const keyFrame = keyFrameIndices.has(submitted);
          activeEncoder.encode(frame, { keyFrame });
          submitted++;
        } finally {
          frame.close();
          wake();
        }
      }
    };

    const consumer = consume().catch(setFault);

    while (fed < total) {
      if (fault || signal?.aborted) break;
      const batchCount = Math.min(PREPROCESS_LIMITS.readBatch, total - fed);
      const batch = await original.video.readSlice(fed, batchCount);
      for (let i = 0; i < batch.length; i++) {
        while (
          !fault &&
          !signal?.aborted &&
          (decoder.decodeQueueSize >= PREPROCESS_LIMITS.decodeQueue ||
            fed - submitted >= PREPROCESS_LIMITS.pendingFrames ||
            pending.length >= PREPROCESS_LIMITS.pendingFrames)
        ) {
          await waitProducer();
        }
        if (fault || signal?.aborted) break;
        const s = samples[fed]!;
        decoder.decode(
          new EncodedVideoChunk({
            type: s.key ? "key" : "delta",
            timestamp: sampleTimestampUs(s.pts, timescale),
            duration: sampleTimestampUs(s.duration, timescale),
            data: batch[i]!,
          }),
        );
        fed++;
      }
    }

    if (!fault && !signal?.aborted) await decoder.flush();
    allDecoded = true;
    wake();
    await consumer;
    if (!fault && !signal?.aborted) await encoder.flush();
    await writeChain;

    if (signal?.aborted) {
      return failIssue(
        isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
        formatDetail(original, width, height),
      );
    }
    if (fault) throw fault;

    await file.close();
    const blob = await file.getBlob();
    if (signal?.aborted) {
      return failIssue(
        isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
        formatDetail(original, width, height),
      );
    }

    const model = buildPreprocessedModel(original, {
      records,
      blob,
      totalBytes: offset,
      meta: outputMeta,
      width,
      height,
      sourceFrameColor,
    });
    if (!model) {
      return failIssue(
        "transcode-preprocess",
        formatDetail(original, width, height, "err=preprocess-consistency"),
      );
    }

    const elapsedMs = Math.max(1, env.now() - startedAt);
    const mediaSec = Math.max(
      0.001,
      original.timeline.interval.end - original.timeline.interval.start,
    );
    const speed = mediaSec / (elapsedMs / 1000);
    ptLog(
      "preprocess done",
      `${Math.round(elapsedMs)}ms`,
      `${speed.toFixed(2)}x`,
      `${offset}B`,
    );
    succeeded = true;
    return {
      ok: true,
      model,
      width,
      height,
      dispose: () => file.remove(),
    };
  } catch (error) {
    if (signal?.aborted) {
      return failIssue(
        isUserCancel() ? "transcode-preprocess-cancel" : "transcode-preprocess",
        formatDetail(original, width, height),
      );
    }
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        // 略過。
      }
    }
    if (encoder && encoder.state !== "closed") {
      try {
        encoder.close();
      } catch {
        // 略過。
      }
    }
    for (const frame of pending.splice(0)) frame.close();
    if (!succeeded) {
      await writeChain.catch(() => {});
      await file.remove().catch(() => {});
    }
  }
}
