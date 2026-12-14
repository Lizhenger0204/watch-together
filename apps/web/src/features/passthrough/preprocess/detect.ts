/**
 * 開播前預處理的觸發判斷與編解碼器設定（docs/specs/passthrough-preprocess.md §1–§2）。
 */
import type { SourceModel } from "../host/source-model";
import { decoderColorSpace } from "../transcode/frame-encode";

export const PREPROCESS_MAX_WIDTH = 3840;
export const PREPROCESS_MAX_HEIGHT = 2160;
export const PREPROCESS_MIN_BITRATE = 8_000_000;
export const PREPROCESS_MAX_BITRATE = 50_000_000;
export const PREPROCESS_DEFAULT_BITRATE = 16_000_000;
export const PREPROCESS_ENCODER_CODEC = "avc1.640033";

export interface DecoderProbeApi {
  isConfigSupported?: (
    config: VideoDecoderConfig,
  ) => Promise<{ supported?: boolean }>;
}

export interface EncoderProbeApi {
  isConfigSupported?: (
    config: VideoEncoderConfig,
  ) => Promise<{ supported?: boolean }>;
}

/** 等比例縮進 3840×2160、寬高取偶數（16:9 的 8K 片源即 3840×2160）。 */
export function preprocessOutputSize(
  sourceWidth: number,
  sourceHeight: number,
): { width: number; height: number } {
  const scale = Math.min(
    1,
    PREPROCESS_MAX_WIDTH / Math.max(2, sourceWidth),
    PREPROCESS_MAX_HEIGHT / Math.max(2, sourceHeight),
  );
  const even = (v: number, max: number) =>
    Math.max(2, Math.min(max, Math.round((v * scale) / 2) * 2));
  return {
    width: even(sourceWidth, PREPROCESS_MAX_WIDTH),
    height: even(sourceHeight, PREPROCESS_MAX_HEIGHT),
  };
}

export function sourceCodecString(model: SourceModel): string | null {
  return /codecs="([^"]+)"/.exec(model.video.mime)?.[1] ?? null;
}

export function sourceVideoBytes(model: SourceModel): number {
  let total = 0;
  for (const s of model.video.samples) total += s.size;
  return total;
}

/** 片源影像位元率夾在 8～50 Mbps（passthrough-preprocess.md §2）。 */
export function preprocessBitrate(model: SourceModel): number {
  const seconds = model.timeline.interval.end - model.timeline.interval.start;
  if (!(seconds > 0)) return PREPROCESS_DEFAULT_BITRATE;
  const bps = (sourceVideoBytes(model) * 8) / seconds;
  if (!Number.isFinite(bps) || bps <= 0) return PREPROCESS_DEFAULT_BITRATE;
  return Math.min(
    PREPROCESS_MAX_BITRATE,
    Math.max(PREPROCESS_MIN_BITRATE, Math.round(bps)),
  );
}

export function preprocessFramerate(model: SourceModel): number {
  if (Number.isFinite(model.video.frameRate) && model.video.frameRate > 0)
    return model.video.frameRate;
  if (Number.isFinite(model.video.frameSeconds) && model.video.frameSeconds > 0)
    return 1 / model.video.frameSeconds;
  return 30;
}

async function isSupported<C>(
  api: {
    isConfigSupported?: (config: C) => Promise<{ supported?: boolean }>;
  },
  config: C,
): Promise<boolean> {
  if (typeof api.isConfigSupported !== "function") return false;
  return api.isConfigSupported(config).then(
    (r) => r.supported === true,
    () => false,
  );
}

/**
 * 判斷這支片是否需要開播前預處理（passthrough-preprocess.md §1 四項條件全部成立才回 true）：
 * 1. P2P 模式；2. H.264 影像軌；3. 硬體解碼探測不支援；4. 軟體解碼探測支援。
 */
export async function shouldPreprocess(
  model: SourceModel,
  opts: {
    p2p?: boolean;
    VideoDecoder?: DecoderProbeApi;
  } = {},
): Promise<boolean> {
  if (opts.p2p === false) return false;
  const entry = model.video.entry;
  if (entry.kind !== "video" || entry.format !== "avc1") return false;
  const codec = sourceCodecString(model);
  if (!codec || !(entry.width > 0) || !(entry.height > 0)) return false;
  const api =
    opts.VideoDecoder ??
    (globalThis as { VideoDecoder?: DecoderProbeApi }).VideoDecoder;
  if (!api || typeof api.isConfigSupported !== "function") return false;
  const base: VideoDecoderConfig = {
    codec,
    description: entry.config,
    codedWidth: entry.width,
    codedHeight: entry.height,
  };
  const hwSupported = await isSupported(api, {
    ...base,
    hardwareAcceleration: "prefer-hardware",
  });
  if (hwSupported) return false;
  return isSupported(api, {
    ...base,
    hardwareAcceleration: "prefer-software",
  });
}

/** 預處理用的軟體解碼設定：先帶容器 `colorSpace` 探測，不被接受時退回不帶 `colorSpace`。 */
export async function probePreprocessDecoder(
  api: DecoderProbeApi | undefined,
  model: SourceModel,
): Promise<VideoDecoderConfig | null> {
  if (!api) return null;
  const entry = model.video.entry;
  const codec = sourceCodecString(model);
  if (entry.kind !== "video" || !codec) return null;
  const base: VideoDecoderConfig = {
    codec,
    description: entry.config,
    codedWidth: entry.width,
    codedHeight: entry.height,
    hardwareAcceleration: "prefer-software",
  };
  const colorSpace = decoderColorSpace(entry);
  if (typeof api.isConfigSupported !== "function") {
    return colorSpace ? { ...base, colorSpace } : base;
  }
  if (colorSpace) {
    const withColor: VideoDecoderConfig = { ...base, colorSpace };
    if (await isSupported(api, withColor)) return withColor;
  }
  return (await isSupported(api, base)) ? base : null;
}

/** 預處理用的硬體編碼設定（只用 `prefer-hardware`，不退軟體編碼）。 */
export function buildPreprocessEncoderConfig(
  model: SourceModel,
): VideoEncoderConfig {
  const entry = model.video.entry;
  if (entry.kind !== "video") throw new Error("沒有影像");
  const { width, height } = preprocessOutputSize(entry.width, entry.height);
  return {
    codec: PREPROCESS_ENCODER_CODEC,
    width,
    height,
    hardwareAcceleration: "prefer-hardware",
    bitrateMode: "variable",
    bitrate: preprocessBitrate(model),
    framerate: preprocessFramerate(model),
    latencyMode: "quality",
    avc: { format: "avc" },
  };
}

export async function probePreprocessEncoder(
  api: EncoderProbeApi | undefined,
  config: VideoEncoderConfig,
): Promise<boolean> {
  if (!api) return false;
  if (typeof api.isConfigSupported !== "function") return true;
  return isSupported(api, config);
}
