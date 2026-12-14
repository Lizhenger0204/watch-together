/**
 * 第二層轉碼的色彩傳遞與影格送編碼輔助（BUG-014，docs/specs/passthrough-transcode.md §3）。
 *
 * 將色彩處理與直送邏輯獨立成檔，避免改動 `slot-decoder.ts` 並降低與 `slot-encoder.ts` 其他任務的合併衝突。
 */
import {
  fromVideoColorSpace,
  mergeColorInfo,
  toVideoColorSpaceInit,
  type ColorSpaceLike,
  type VideoColorInfo,
} from "../fmp4/color";
import type { VideoEntry } from "../fmp4/sample-entry";
import { pickDecoders } from "./codec-setup";

/** 從片源 video sample entry 取得傳給 `VideoDecoder.configure` 的 `colorSpace`。 */
export function decoderColorSpace(
  entry: VideoEntry,
): VideoColorSpaceInit | undefined {
  return toVideoColorSpaceInit(entry.color);
}

/**
 * 探測可用的解碼器設定：若片源帶有容器色彩資訊則先帶 `colorSpace` 探測，
 * 若目前平台不接受帶 `colorSpace` 的組態則退回不帶 `colorSpace` 重探測。
 */
export async function pickDecodersWithColor(
  api: Parameters<typeof pickDecoders>[0],
  base: VideoDecoderConfig,
  colorSpace: VideoColorSpaceInit | undefined,
  hardwareOnly = false,
): Promise<VideoDecoderConfig[]> {
  if (!colorSpace) return pickDecoders(api, base, hardwareOnly);
  try {
    return await pickDecoders(api, { ...base, colorSpace }, hardwareOnly);
  } catch {
    return pickDecoders(api, base, hardwareOnly);
  }
}

/**
 * 直接將解碼器輸出的 `VideoFrame` 交給 `VideoEncoder`（不經 2D `OffscreenCanvas`），
 * 保留原始 YUV 像素、色域、轉移曲線、矩陣與範圍；縮放與 10-bit 轉換交由 `VideoEncoder` 原生處理。
 * 若首格因段首漏格需對齊時段起點（BUG-013，`frame.timestamp !== timestamp`），改以
 * `new VideoFrame(frame, { timestamp, duration })` 淺包覆覆寫時間戳並於送編碼後立即關閉，不經 canvas。
 *
 * 回傳該影格的色彩資訊（供編碼器未回報 `decoderConfig.colorSpace` 時補齊 `colr` box）。
 */
export function encodeDecodedFrame(
  encoder: VideoEncoder,
  frame: VideoFrame,
  timestamp: number,
  options: VideoEncoderEncodeOptions,
): VideoColorInfo | null {
  const color = fromVideoColorSpace(
    (frame as { colorSpace?: ColorSpaceLike | null }).colorSpace,
  );
  if (frame.timestamp === timestamp) {
    encoder.encode(frame, options);
    return color;
  }
  const rebased = new VideoFrame(frame, {
    timestamp,
    duration: frame.duration ?? undefined,
  });
  try {
    encoder.encode(rebased, options);
  } finally {
    rebased.close();
  }
  return color;
}

/** 決定寫入 fMP4 `initSegment` 的輸出色彩：編碼器回報優先，缺失欄位由來源影格與容器補齊。 */
export function resolveEncodedColor(
  encoderColorSpace: ColorSpaceLike | null | undefined,
  sourceFrameColor: VideoColorInfo | null | undefined,
  containerColor: VideoColorInfo | null | undefined,
): VideoColorInfo | undefined {
  return mergeColorInfo(
    fromVideoColorSpace(encoderColorSpace),
    sourceFrameColor,
    containerColor,
  );
}
