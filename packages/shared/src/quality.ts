import {
  qualitySchema,
  type Quality,
  type QualityLevel,
  type TranscodeQualityLevel,
} from "./schemas/common";

// 畫質（docs/specs/streaming.md §2、T-151）：房主用三條分段滑桿調整解析度、畫質等級、FPS。
// 房間只記住檔位（Quality）；第二層以畫質等級對應 QP（起點），兩層都受原片百分比的等級上限約束（T-154），
// 第三層由 resolveQuality() 換算位元率與下限。

/** 新房間的畫質：1080P、標準畫質、30 FPS。 */
export const DEFAULT_QUALITY: Quality = {
  height: 1080,
  level: "standard",
  fps: 30,
};

/** 第二層 WebCodecs `bitrateMode: "quantizer"` 的四級目標 QP（數字越小畫質越高，T-151）。 */
export const QUALITY_LEVEL_QP: Readonly<Record<TranscodeQualityLevel, number>> =
  {
    low: 32,
    standard: 26,
    high: 22,
    ultra: 18,
  };

/**
 * 各畫質等級的位元率上限 = 原片位元率的百分比（T-154，使用者 2026-12-12 決定；quality-levels.md §1）。
 * 四個等級再與 `BITRATE_BY_TIER_AND_LEVEL` 取較小值（`levelBitrateCap`）。
 */
export const QUALITY_LEVEL_SOURCE_SHARE: Readonly<
  Record<QualityLevel, number>
> = {
  low: 0.3,
  standard: 0.45,
  high: 0.6,
  ultra: 0.8,
  source: 1,
};

/** 把房間畫質等級轉成第二層轉碼用的等級（`"source"` 對應最高轉碼檔 `"ultra"`）。 */
export function transcodeQualityLevel(
  level: QualityLevel,
): TranscodeQualityLevel {
  return level === "source" ? "ultra" : level;
}

type ResolutionTier = 720 | 900 | 1080 | 1440 | 2160;

/** 依實際送出高度歸類解析度級距；未知（≤ 0）時以 1080 估計。 */
function resolutionTier(height: number): ResolutionTier {
  if (!(height > 0)) return 1080;
  if (height <= 720) return 720;
  if (height <= 900) return 900;
  if (height <= 1080) return 1080;
  if (height <= 1440) return 1440;
  return 2160;
}

/**
 * 第三層保底位元率下限（bps，使用者 2026-12-02 決定：720P ≥ 1、1080P ≥ 3、2K ≥ 6、4K ≥ 9 Mbps）。
 * 900P ≥ 2 Mbps（使用者 2026-12-09 決定，T-151）。經 TURN 時下限取 min(解析度下限, 8 Mbps)（4K ≥ 9 Mbps 只適用直連）。
 */
export const MIN_BITRATE_BY_TIER: Readonly<Record<ResolutionTier, number>> = {
  720: 1_000_000,
  900: 2_000_000,
  1080: 3_000_000,
  1440: 6_000_000,
  2160: 9_000_000,
};

/** 依實際送出高度查第三層保底位元率下限（bps）。 */
export function minBitrateForHeight(height: number): number {
  return MIN_BITRATE_BY_TIER[resolutionTier(height)];
}

/** 第三層依解析度與畫質等級換算的目標位元率（bps）；亦作第二層不支援 quantizer 時的 VBR 參考值。 */
export const BITRATE_BY_TIER_AND_LEVEL: Readonly<
  Record<ResolutionTier, Readonly<Record<TranscodeQualityLevel, number>>>
> = {
  720: {
    low: 2_000_000,
    standard: 4_000_000,
    high: 6_000_000,
    ultra: 10_000_000,
  },
  900: {
    low: 3_000_000,
    standard: 6_000_000,
    high: 9_000_000,
    ultra: 14_000_000,
  },
  1080: {
    low: 4_000_000,
    standard: 8_000_000,
    high: 12_000_000,
    ultra: 20_000_000,
  },
  1440: {
    low: 7_000_000,
    standard: 12_000_000,
    high: 20_000_000,
    ultra: 30_000_000,
  },
  2160: {
    low: 12_000_000,
    standard: 20_000_000,
    high: 32_000_000,
    ultra: 45_000_000,
  },
};

/** 各解析度在第二層 QP 轉碼下的合理封頂（bps），避免極端雜訊畫面超過收看者下載頻寬。 */
export const TRANSCODE_MAX_VIDEO_BPS_BY_TIER: Readonly<
  Record<ResolutionTier, number>
> = {
  720: 12_000_000,
  900: 16_000_000,
  1080: 25_000_000,
  1440: 38_000_000,
  2160: 50_000_000,
};

/** 依高度與畫質等級查對應位元率（bps）。 */
export function bitrateForLevel(
  height: number,
  level: TranscodeQualityLevel,
): number {
  return BITRATE_BY_TIER_AND_LEVEL[resolutionTier(height)][level];
}

/**
 * 畫質等級的**影像**位元率上限（bps，T-154，quality-levels.md §1）：
 * `min(原片影音位元率 × 百分比, 換算表在 height 的值) − 音軌位元率`，至少 1 bps。
 * 百分比與換算表都套在**影音合計**（「實際送出量 ≤ 等級目標」），音軌不能按比例縮，所以從影像扣掉。
 * 原片位元率量不到（null、≤ 0、非有限值）時只用換算表。`audioBitrate` 省略時為 0：回傳值就是影音合計目標
 * （面板、開播前預估顯示用）。
 */
export function levelBitrateCap(
  height: number,
  level: TranscodeQualityLevel,
  sourceBitrate: number | null,
  audioBitrate = 0,
): number {
  const table = bitrateForLevel(height, level);
  const media = isKnownBitrate(sourceBitrate)
    ? Math.min(table, sourceBitrate * QUALITY_LEVEL_SOURCE_SHARE[level])
    : table;
  return Math.max(1, Math.floor(media - Math.max(0, audioBitrate)));
}

/**
 * 第三層四個百分比等級的影像上限下限（bps，quality-levels.md §1）：只有音訊就超過等級目標的極低位元率片源
 * 才會用到，免得 WebRTC 影像上限低到停送畫面。
 */
export const LEVEL_MIN_VIDEO_BITRATE = 300_000;

/**
 * 第三層的等級上限（影像編碼 maxBitrate，quality-levels.md §1）：
 * `min(換算表, max(原片 × 百分比 − AUDIO_MAX_BITRATE, LEVEL_MIN_VIDEO_BITRATE))`。
 * 換算表照 T-151 仍是影像編碼上限（音訊另以 Opus 送出、最多 128 kbps）；百分比套影音合計，所以扣掉音訊。
 */
function relayLevelCap(
  height: number,
  level: TranscodeQualityLevel,
  sourceBitrate: number | null,
): number {
  const table = bitrateForLevel(height, level);
  if (!isKnownBitrate(sourceBitrate)) return table;
  return Math.min(
    table,
    Math.max(
      LEVEL_MIN_VIDEO_BITRATE,
      Math.floor(
        sourceBitrate * QUALITY_LEVEL_SOURCE_SHARE[level] - AUDIO_MAX_BITRATE,
      ),
    ),
  );
}

/**
 * 第三層「原片」等級的影像上限：`min(SOURCE_BITRATE_MAX, max(原片 − AUDIO_MAX_BITRATE, LEVEL_MIN_VIDEO_BITRATE))`；
 * 量不到原片位元率時用 `SOURCE_BITRATE_FALLBACK`（quality-levels.md §1）。
 */
function sourceLiveCap(sourceBitrate: number | null): number {
  if (!isKnownBitrate(sourceBitrate)) return SOURCE_BITRATE_FALLBACK;
  return Math.min(
    SOURCE_BITRATE_MAX,
    Math.max(
      LEVEL_MIN_VIDEO_BITRATE,
      Math.floor(sourceBitrate - AUDIO_MAX_BITRATE),
    ),
  );
}

function isKnownBitrate(bps: number | null): bps is number {
  return bps !== null && bps > 0 && Number.isFinite(bps);
}

/**
 * 第二層轉碼的自動安全上限（影像位元率，bps，passthrough.md §8）。
 * 同時受房主上傳預算單流份額（`0.7 × 0.8 / 1.1` 扣掉原音軌）與解析度封頂約束。
 */
export function safeTranscodeVideoBps(
  uploadBps: number,
  height: number,
  audioBps = 0,
): number {
  const budgetCap = Math.max(
    500_000,
    Math.floor((uploadBps * 0.7 * 0.8) / 1.1) - Math.max(0, audioBps),
  );
  const resCap = TRANSCODE_MAX_VIDEO_BPS_BY_TIER[resolutionTier(height)];
  return Math.min(budgetCap, resCap);
}

/** 送給第三層 sender 的編碼目標（streaming.md §2）。 */
export type EncodingTarget = {
  /**
   * 目標高度；片源比較矮時不放大（scaleResolutionDownBy 最小為 1）。
   * null：「原片」解析度，不縮放。傳輸層換片時依新 track 的高度重算（streaming.md §9）。
   */
  targetHeight: number | null;
  /** 第三層上限（bps）。 */
  maxBitrate: number;
  /** 第三層保底下限（bps，供本機 answer SDP `x-google-min-bitrate` 使用）。 */
  minBitrate: number;
  /** null：不限制，沿用片源幀率。 */
  maxFramerate: number | null;
};

/** 「原片位元率」量不到（片長未知等）時使用的位元率。 */
export const SOURCE_BITRATE_FALLBACK = 15_000_000;
/** 「原片位元率」的上限，避免極高碼率的原片把上傳塞滿。 */
export const SOURCE_BITRATE_MAX = 50_000_000;

/**
 * 由檔案大小與片長估計原片平均位元率（含音軌，bps）。量不到時回 null。
 */
export function estimateSourceBitrate(
  fileBytes: number,
  durationSeconds: number,
): number | null {
  if (!(fileBytes > 0) || !(durationSeconds > 0)) return null;
  if (!Number.isFinite(durationSeconds)) return null;
  return Math.round((fileBytes * 8) / durationSeconds);
}

/** 「原片位元率」實際使用的值：夾在上限內，量不到時用 SOURCE_BITRATE_FALLBACK。 */
export function sourceBitrateOrFallback(sourceBitrate: number | null): number {
  if (sourceBitrate === null || !(sourceBitrate > 0))
    return SOURCE_BITRATE_FALLBACK;
  return Math.min(sourceBitrate, SOURCE_BITRATE_MAX);
}

/** 把房間畫質檔位解析成第三層編碼參數（`sourceBitrate`、`sourceHeight` 未知時可為 null）。 */
export function resolveQuality(
  quality: Quality,
  sourceBitrate: number | null,
  sourceHeight: number | null = null,
): EncodingTarget {
  const targetHeight = quality.height === "source" ? null : quality.height;
  const effectiveHeight = sentVideoHeight(sourceHeight ?? 0, targetHeight);
  const floor = minBitrateForHeight(effectiveHeight);
  // T-154：上限優先於保底下限（quality-levels.md §1 方案 B，使用者 2026-12-12 決定；「原片」= 100%，協調者 2026-12-12 裁定），
  // 做法同經 TURN 的 8 Mbps（`relayEncodingTarget`）。
  const maxBitrate =
    quality.level === "source"
      ? sourceLiveCap(sourceBitrate)
      : relayLevelCap(effectiveHeight, quality.level, sourceBitrate);
  const minBitrate = Math.min(floor, maxBitrate);
  return {
    targetHeight,
    maxBitrate,
    minBitrate,
    maxFramerate: quality.fps === "source" ? null : quality.fps,
  };
}

/**
 * 實際送出的高度超過此值時，編碼改用 `maintain-resolution`（ADR 0004 D3）：
 * 房主選了高畫質，頻寬或 CPU 不夠時改掉幀，不降解析度。
 */
export const MAINTAIN_RESOLUTION_ABOVE_HEIGHT = 1080;

/** 實際送出的高度超過此值、畫質等級為最低時，畫質面板提示調高畫質。 */
export const HIGH_RESOLUTION_HINT_ABOVE_HEIGHT = 1440;

/**
 * 實際送出的高度：不超過片源（不放大）；`targetHeight` 為 null（原片）時就是片源高度。
 * 片源高度未知（0 或負值）時回 `targetHeight ?? 0`。
 */
export function sentVideoHeight(
  sourceHeight: number,
  targetHeight: number | null,
): number {
  if (!(sourceHeight > 0)) return targetHeight ?? 0;
  return targetHeight === null
    ? sourceHeight
    : Math.min(sourceHeight, targetHeight);
}

export type VideoEncodingPolicy = {
  /** ≥ 1；原片或片源較矮時為 1。 */
  scaleResolutionDownBy: number;
  degradationPreference: "maintain-framerate" | "maintain-resolution";
};

/** 依片源高度與目標高度算出縮放與降級策略（streaming.md §2，ADR 0004 D3）。p2p／relay 共用。 */
export function videoEncodingPolicy(
  sourceHeight: number,
  targetHeight: number | null,
): VideoEncodingPolicy {
  const scaleResolutionDownBy =
    targetHeight === null || !(sourceHeight > 0)
      ? 1
      : Math.max(1, sourceHeight / targetHeight);
  return {
    scaleResolutionDownBy,
    degradationPreference:
      sentVideoHeight(sourceHeight, targetHeight) >
      MAINTAIN_RESOLUTION_ABOVE_HEIGHT
        ? "maintain-resolution"
        : "maintain-framerate",
  };
}

export function sameQuality(a: Quality, b: Quality): boolean {
  return a.height === b.height && a.level === b.level && a.fps === b.fps;
}

export function sameEncodingTarget(a: EncodingTarget, b: EncodingTarget) {
  return (
    a.targetHeight === b.targetHeight &&
    a.maxBitrate === b.maxBitrate &&
    a.minBitrate === b.minBitrate &&
    a.maxFramerate === b.maxFramerate
  );
}

/**
 * 讀取伺服器儲存的畫質。舊版房間存的格式（字串預設名稱或 T-151 以前的 `{ height, bitrate, fps }`）
 * 無法解析時一律回到預設。
 */
export function parseStoredQuality(value: unknown): Quality {
  const parsed = qualitySchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_QUALITY;
}

export const AUDIO_MAX_BITRATE = 128_000;

/** 經 TURN（中繼）的影像上限（ADR 0007 附錄 H）：第二層的轉碼目標與第三層的 `maxBitrate` 都不超過這個值。 */
export const RELAY_MAX_BITRATE = 8_000_000;

/** 經 TURN 時的編碼目標：位元率上限與下限都壓在 `RELAY_MAX_BITRATE` 以內，其他不變。 */
export function relayEncodingTarget(target: EncodingTarget): EncodingTarget {
  const maxBitrate = Math.min(target.maxBitrate, RELAY_MAX_BITRATE);
  const minBitrate = Math.min(target.minBitrate, maxBitrate);
  if (maxBitrate === target.maxBitrate && minBitrate === target.minBitrate)
    return target;
  return { ...target, maxBitrate, minBitrate };
}

/** P2P 預估總上傳量超過此值時提示房主（streaming.md §2）。 */
export const P2P_TOTAL_BITRATE_WARNING = 60_000_000;
