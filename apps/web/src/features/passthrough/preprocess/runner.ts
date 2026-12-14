/**
 * 開播前預處理執行器（docs/specs/passthrough-preprocess.md §2–§6）：
 * 軟體解碼原片 H.264 → 硬體編碼器內部縮成 4K H.264 → 逐 chunk 寫進 OPFS →
 * 邊處理邊查一致性、10 秒無進展逾時，完成後依時間重新對應片段表並回傳第二層專用的 `SourceModel`。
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
import { copyDescription } from "../transcode/slot-encoder-config";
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
  buildSlotBoundsUs,
  expectedSlotCounts,
  samePreprocessDecoderConfig,
  sampleTimestampUs,
  slotIndexForTimestampUs,
  type PreprocessChunkRecord,
  type PreprocessOutputMeta,
} from "./track";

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
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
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
  if (
    entry.kind !== "video" ||
    original.video.samples.length === 0 ||
    original.plan.rows.length === 0
  ) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, 0, 0, "err=no-video"),
    );
  }
  const { width, height } = preprocessOutputSize(entry.width, entry.height);
  const { signal } = opts;
  const abortedResult = () =>
    failIssue(
      signal?.reason === "cancel"
        ? "transcode-preprocess-cancel"
        : "transcode-preprocess",
      formatDetail(original, width, height),
    );
  if (signal?.aborted) return abortedResult();

  let env: PreprocessEnv;
  try {
    env =
      opts.env?.VideoDecoder && opts.env?.VideoEncoder
        ? {
            VideoDecoder: opts.env.VideoDecoder,
            VideoEncoder: opts.env.VideoEncoder,
            storage: opts.env.storage ?? browserPreprocessStorage(),
            now: opts.env.now ?? (() => performance.now()),
            setTimeout: opts.env.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
            clearTimeout:
              opts.env.clearTimeout ??
              ((id) => clearTimeout(id as ReturnType<typeof setTimeout>)),
          }
        : { ...browserPreprocessEnv(), ...opts.env };
  } catch (error) {
    if (signal?.aborted) return abortedResult();
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  }

  const videoBytes = sourceVideoBytes(original);
  const quota = await checkPreprocessQuota(env.storage, videoBytes);
  if (signal?.aborted) return abortedResult();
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
  if (signal?.aborted) return abortedResult();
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
  if (signal?.aborted) return abortedResult();
  if (!encoderOk) {
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, "err=unsupported-config"),
    );
  }

  let file: PreprocessFileHandle;
  try {
    file = await env.storage.openFile(createPreprocessFileName());
  } catch (error) {
    if (signal?.aborted) return abortedResult();
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  }

  const samples = original.video.samples;
  const totalSamples = samples.length;
  const timescale = original.video.timescale;
  const sourceFps = preprocessFramerate(original);
  const slotStartsUs = buildSlotBoundsUs(original.plan.rows);
  const { counts: expectedCounts, total: expectedTotal } = expectedSlotCounts(
    original,
    slotStartsUs,
  );
  const slotStarted = new Array<boolean>(slotStartsUs.length).fill(false);
  const encodedSlotCounts = new Array<number>(slotStartsUs.length).fill(0);

  const startedAt = env.now();
  const estimator = new ProgressEstimator(
    expectedTotal,
    startedAt,
    width,
    height,
  );
  let lastProgressAt = startedAt;
  let lastPercent = -1;

  ptLog(
    "preprocess start",
    `${entry.width}x${entry.height}→${width}x${height}`,
    quota.availableBytes === null
      ? "unknown"
      : `${mib(quota.availableBytes)}MiB`,
  );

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
  let finished = false;
  let stallTimer: unknown = null;
  const clearStallTimer = () => {
    if (stallTimer !== null) {
      env.clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const pending: VideoFrame[] = [];
  let decoder: VideoDecoder | null = null;
  let encoder: VideoEncoder | null = null;
  const closeCodecsAndPending = () => {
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
    for (const frame of pending.splice(0)) frame.close();
  };

  const setFault = (error: unknown) => {
    fault ??= error;
    clearStallTimer();
    wake();
  };

  const touchProgress = () => {
    clearStallTimer();
    if (fault || signal?.aborted || finished) return;
    stallTimer = env.setTimeout(() => {
      stallTimer = null;
      setFault(new TranscodeError("error", "preprocess-timeout"));
      closeCodecsAndPending();
    }, PREPROCESS_LIMITS.stallTimeoutMs);
  };

  const records: PreprocessChunkRecord[] = [];
  let offset = 0;
  let encodedCount = 0;
  let lastEncodedPtsUs = -Infinity;
  let fed = 0;
  let decodedHandled = 0;
  let allDecoded = false;
  let writeBacklog = 0;
  let writeChain: Promise<void> = Promise.resolve();
  let outputMeta: PreprocessOutputMeta | null = null;
  let sourceFrameColor: VideoColorInfo | null = null;
  let succeeded = false;

  const onAbort = () => {
    clearStallTimer();
    closeCodecsAndPending();
    wake();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) return abortedResult();
    opts.onProgress?.({ percent: 0, remainingSeconds: null, width, height });

    encoder = new env.VideoEncoder({
      output: (chunk, meta) => {
        if (fault || signal?.aborted) return;
        touchProgress();
        // 一致性規則 1：PTS 嚴格遞增。
        if (!(chunk.timestamp > lastEncodedPtsUs)) {
          setFault(new TranscodeError("error", "preprocess-consistency"));
          return;
        }
        lastEncodedPtsUs = chunk.timestamp;

        // 一致性規則 2：每個時段的第一格必須是關鍵影格。
        const slot = slotIndexForTimestampUs(slotStartsUs, chunk.timestamp);
        if (slot < 0) {
          setFault(new TranscodeError("error", "preprocess-consistency"));
          return;
        }
        if (encodedSlotCounts[slot] === 0 && chunk.type !== "key") {
          setFault(new TranscodeError("error", "preprocess-consistency"));
          return;
        }
        encodedSlotCounts[slot]!++;
        if (encodedSlotCounts[slot]! > expectedCounts[slot]!) {
          setFault(new TranscodeError("error", "preprocess-consistency"));
          return;
        }

        // 一致性規則 3：decoderConfig 後續再出現時必須與第一份一致。
        const dc = meta?.decoderConfig;
        if (dc) {
          if (!outputMeta) {
            if (!dc.description || !dc.codec) {
              setFault(new TranscodeError("error", "preprocess-consistency"));
              return;
            }
            outputMeta = {
              codec: dc.codec,
              description: copyDescription(dc.description),
              codedWidth: dc.codedWidth ?? width,
              codedHeight: dc.codedHeight ?? height,
              colorSpace: (dc as { colorSpace?: ColorSpaceLike | null })
                .colorSpace,
            };
          } else if (!samePreprocessDecoderConfig(outputMeta, dc)) {
            setFault(new TranscodeError("error", "preprocess-consistency"));
            return;
          }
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
          !signal?.aborted &&
          (progress.percent !== lastPercent ||
            now - lastProgressAt >= PREPROCESS_LIMITS.progressIntervalMs ||
            encodedCount === expectedTotal)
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
        touchProgress();
        pending.push(frame);
        wake();
      },
      error: setFault,
    });
    decoder.ondequeue = wake;
    encoder.ondequeue = wake;

    encoder.configure(encoderConfig);
    decoder.configure(decoderConfig);
    touchProgress();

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
          const slot = slotIndexForTimestampUs(slotStartsUs, frame.timestamp);
          if (slot >= 0) {
            if (!sourceFrameColor) {
              const color = fromVideoColorSpace(
                (frame as { colorSpace?: ColorSpaceLike | null }).colorSpace,
              );
              if (color) sourceFrameColor = color;
            }
            const keyFrame = !slotStarted[slot];
            slotStarted[slot] = true;
            activeEncoder.encode(frame, { keyFrame });
          }
          decodedHandled++;
        } finally {
          frame.close();
          wake();
        }
      }
    };

    const consumer = consume().catch(setFault);

    while (fed < totalSamples) {
      if (fault || signal?.aborted) break;
      const batchCount = Math.min(
        PREPROCESS_LIMITS.readBatch,
        totalSamples - fed,
      );
      const batch = await original.video.readSlice(fed, batchCount);
      if (fault || signal?.aborted) break;
      for (let i = 0; i < batch.length; i++) {
        while (
          !fault &&
          !signal?.aborted &&
          (decoder.decodeQueueSize >= PREPROCESS_LIMITS.decodeQueue ||
            fed - decodedHandled >= PREPROCESS_LIMITS.pendingFrames ||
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
        touchProgress();
      }
    }

    if (!fault && !signal?.aborted) await decoder.flush();
    allDecoded = true;
    wake();
    await consumer;
    if (!fault && !signal?.aborted) await encoder.flush();
    await writeChain;

    if (signal?.aborted) return abortedResult();
    if (fault) throw fault;

    await file.close();
    if (signal?.aborted) return abortedResult();
    const blob = await file.getBlob();
    if (signal?.aborted) return abortedResult();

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

    finished = true;
    clearStallTimer();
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
    if (signal?.aborted) return abortedResult();
    return failIssue(
      "transcode-preprocess",
      formatDetail(original, width, height, `err=${errorCode(error)}`),
    );
  } finally {
    finished = true;
    clearStallTimer();
    signal?.removeEventListener("abort", onAbort);
    closeCodecsAndPending();
    if (!succeeded) {
      await writeChain.catch(() => {});
      await file.remove().catch(() => {});
    }
  }
}
