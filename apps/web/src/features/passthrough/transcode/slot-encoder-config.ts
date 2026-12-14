/**
 * `SlotEncoder` 的共用型別、尺寸與設定比對輔助（從 `slot-encoder.ts` 拆出，遵守單檔 20 KB 上限）。
 */
import type { TranscodeQualityLevel } from "@project/shared";
import { sameColorInfo, type VideoColorInfo } from "../fmp4/color";
import { TranscodeError } from "./codec-setup";

export const TRANSCODE_TIMESCALE = 90_000;

export function transcodeTick(seconds: number) {
  return Math.round(seconds * TRANSCODE_TIMESCALE);
}

export interface TranscodeTarget {
  height: number;
  /** 轉碼畫質等級（T-151）。 */
  level: TranscodeQualityLevel;
  /** `quantizer` 模式每格的目標 QP（`QUALITY_LEVEL_QP[level]`）。 */
  qp: number;
  /** `variable` 退路的參考位元率（bps，影像；實際用 `min(bitrate, maxVideoBitrate)`）。 */
  bitrate: number;
  /** 自動安全上限（bps，影像）。 */
  maxVideoBitrate: number;
  /** 原片畫質的片源影像平均位元率上限。 */
  sourceVideoCap?: number;
  /**
   * 等級上限（bps，影像全片平均，T-154）：全片影像位元組預算依此分配給各時段（`sourceSlotByteLimits`），
   * 每段封裝後不超過自己的預算。「原片」等於 `sourceVideoCap`。未設定時不設片段預算（只有 4 MiB 單段上限）。
   */
  levelVideoCap?: number;
  /** 預處理改讀 4K 版本時，依原片模型與片段表算出的各段影像預算（passthrough-preprocess.md §3）。 */
  slotByteLimits?: number[];
  maxFramerate?: number | null;
}

export interface EncodedSlot {
  /** 每格（呈現順序）：時間戳（微秒）、時長（微秒）、是否關鍵影格、資料。 */
  frames: {
    timestamp: number;
    duration: number;
    key: boolean;
    data: Uint8Array;
  }[];
  /** 這個時段的轉碼耗時（毫秒）。 */
  elapsedMs: number;
}

export interface EncoderOutputConfig {
  codec: string;
  description: Uint8Array;
  width: number;
  height: number;
  /** 輸出色彩資訊（供 fMP4 `colr` box，BUG-014）。 */
  color?: VideoColorInfo;
}

/** 測試可注入的 WebCodecs 建構子。 */
export interface Codecs {
  VideoDecoder: typeof VideoDecoder;
  VideoEncoder: typeof VideoEncoder;
  /** 已不再經 2D canvas 縮放；保留選填相容既有測試介面。 */
  createCanvas?: (width: number, height: number) => OffscreenCanvas;
  now(): number;
}

export function browserCodecs(): Codecs {
  const g = globalThis as Partial<Codecs>;
  if (!g.VideoDecoder) throw new TranscodeError("decoder", "missing-api");
  if (!g.VideoEncoder) throw new TranscodeError("encoder", "missing-api");
  return {
    VideoDecoder: g.VideoDecoder,
    VideoEncoder: g.VideoEncoder,
    now: () => performance.now(),
  };
}

/** 依輸出尺寸挑 H.264 profile／level（High；1080P 用 4.2 以支援 60 fps，4K 用 5.1）。 */
export function encoderCodec(width: number, height: number): string {
  return width * height > 1920 * 1088 ? "avc1.640033" : "avc1.64002a";
}

/** `decoderConfig.description` 可能是 ArrayBuffer 或任一 view（含 byteOffset）。 */
export function copyDescription(
  description: AllowSharedBufferSource,
): Uint8Array {
  const view = ArrayBuffer.isView(description)
    ? new Uint8Array(
        description.buffer,
        description.byteOffset,
        description.byteLength,
      )
    : new Uint8Array(description);
  return view.slice();
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function outputSize(
  sourceWidth: number,
  sourceHeight: number,
  targetHeight: number,
) {
  const height = Math.min(targetHeight, sourceHeight) & ~1;
  const width = Math.round((sourceWidth * height) / sourceHeight / 2) * 2;
  return { width, height };
}

/** 一次轉碼嘗試的輸出與當時的編碼器設定（重轉後只能改送設定相同的嘗試）。 */
export type Attempt = {
  frames: EncodedSlot["frames"];
  payload: number;
  bytes: number;
  config: EncoderOutputConfig | null;
};

export function sameEncoderConfig(
  a: EncoderOutputConfig | null,
  b: EncoderOutputConfig,
): boolean {
  return (
    a !== null &&
    a.codec === b.codec &&
    sameBytes(a.description, b.description) &&
    sameColorInfo(a.color, b.color)
  );
}
