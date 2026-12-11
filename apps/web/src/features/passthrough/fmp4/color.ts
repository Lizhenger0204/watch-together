/**
 * ISO/IEC 23091-4（ITU-T H.273）CICP 色彩資訊與 MP4 `colr`（`nclx`）box 轉換（BUG-014）。
 *
 * 用於：
 * 1. 拆檔時讀取片源容器的 `colr`（MP4）或 `colorSpace`（MKV）傳給 `VideoDecoder`；
 * 2. 轉碼輸出時整合 `VideoEncoder` 的 `decoderConfig.colorSpace` 與來源色彩，寫入 fMP4 `initSegment` 的 `colr` box。
 */
import { box, ByteWriter, type Bytes } from "./boxes";

/** CICP `unspecified` 代碼（ISO/IEC 23091-4）。 */
export const COLOR_UNSPECIFIED = 2;

/** 以 H.273 CICP 代碼表示的視訊色彩資訊；缺省欄位代表未標示。 */
export interface VideoColorInfo {
  primaries?: number;
  transfer?: number;
  matrix?: number;
  fullRange?: boolean;
}

/** 相容 Chrome 已實作、但 TS 預設 DOM 型別尚未收錄的 `VideoColorSpace` 字串（例如 `bt2020`、`pq`）。 */
export interface ColorSpaceLike {
  readonly primaries?: string | null;
  readonly transfer?: string | null;
  readonly matrix?: string | null;
  readonly fullRange?: boolean | null;
}

const PRIMARIES_TO_CODE: Record<string, number> = {
  bt709: 1,
  bt470m: 4,
  bt470bg: 5,
  smpte170m: 6,
  smpte240m: 7,
  film: 8,
  bt2020: 9,
  smpte428: 10,
  smpte431: 11,
  smpte432: 12,
};

const CODE_TO_PRIMARIES: Record<number, string> = {
  1: "bt709",
  5: "bt470bg",
  6: "smpte170m",
  9: "bt2020",
  12: "smpte432",
};

const TRANSFER_TO_CODE: Record<string, number> = {
  bt709: 1,
  gamma22: 4,
  gamma28: 5,
  smpte170m: 6,
  smpte240m: 7,
  linear: 8,
  "iec61966-2-4": 11,
  "bt1361-ecg": 12,
  "iec61966-2-1": 13,
  "bt2020-10bit": 14,
  "bt2020-12bit": 15,
  pq: 16,
  smpte2084: 16,
  hlg: 18,
  "arib-std-b67": 18,
};

const CODE_TO_TRANSFER: Record<number, string> = {
  1: "bt709",
  6: "smpte170m",
  8: "linear",
  13: "iec61966-2-1",
  16: "pq",
  18: "hlg",
};

const MATRIX_TO_CODE: Record<string, number> = {
  rgb: 0,
  bt709: 1,
  fcc: 4,
  bt470bg: 5,
  smpte170m: 6,
  smpte240m: 7,
  "bt2020-ncl": 9,
  "bt2020-cl": 10,
};

const CODE_TO_MATRIX: Record<number, string> = {
  0: "rgb",
  1: "bt709",
  4: "fcc",
  5: "bt470bg",
  6: "smpte170m",
  9: "bt2020-ncl",
};

function validCode(code: number | undefined): number | undefined {
  if (
    code === undefined ||
    !Number.isInteger(code) ||
    code < 0 ||
    code > 0xffff ||
    code === COLOR_UNSPECIFIED
  )
    return undefined;
  return code;
}

/** 至少有一個明確的色彩欄位才回傳正規化後的物件，否則回傳 null。 */
export function normalizeColorInfo(
  color: VideoColorInfo | null | undefined,
): VideoColorInfo | null {
  if (!color) return null;
  const out: VideoColorInfo = {};
  const primaries = validCode(color.primaries);
  const transfer = validCode(color.transfer);
  const matrix = validCode(color.matrix);
  if (primaries !== undefined) out.primaries = primaries;
  if (transfer !== undefined) out.transfer = transfer;
  if (matrix !== undefined) out.matrix = matrix;
  if (typeof color.fullRange === "boolean") out.fullRange = color.fullRange;
  return Object.keys(out).length > 0 ? out : null;
}

/** 解析 MP4 `colr` box 內容（不含 box 標頭）；僅處理 `nclx`（ISO/IEC 14496-12 §12.1.5）。 */
export function parseColrBox(data: Uint8Array): VideoColorInfo | null {
  if (data.byteLength < 11) return null;
  if (
    data[0] !== 0x6e || // 'n'
    data[1] !== 0x63 || // 'c'
    data[2] !== 0x6c || // 'l'
    data[3] !== 0x78 // 'x'
  )
    return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const primaries = view.getUint16(4);
  const transfer = view.getUint16(6);
  const matrix = view.getUint16(8);
  const fullRange = (view.getUint8(10) & 0x80) !== 0;
  return normalizeColorInfo({ primaries, transfer, matrix, fullRange });
}

/** 產生 MP4 `colr`（`nclx`）box；若無任何明確色彩欄位則回傳 null。 */
export function encodeColrBox(
  color: VideoColorInfo | null | undefined,
): Bytes | null {
  const norm = normalizeColorInfo(color);
  if (!norm) return null;
  const payload = new ByteWriter()
    .ascii("nclx")
    .u16(norm.primaries ?? COLOR_UNSPECIFIED)
    .u16(norm.transfer ?? COLOR_UNSPECIFIED)
    .u16(norm.matrix ?? COLOR_UNSPECIFIED)
    .u8(norm.fullRange ? 0x80 : 0x00)
    .bytes();
  return box("colr", payload);
}

/** 將 WebCodecs `VideoColorSpace`／`VideoColorSpaceInit` 轉為 CICP 色彩資訊。 */
export function fromVideoColorSpace(
  cs: ColorSpaceLike | null | undefined,
): VideoColorInfo | null {
  if (!cs) return null;
  const primaries = cs.primaries
    ? PRIMARIES_TO_CODE[cs.primaries.toLowerCase()]
    : undefined;
  const transfer = cs.transfer
    ? TRANSFER_TO_CODE[cs.transfer.toLowerCase()]
    : undefined;
  const matrix = cs.matrix
    ? MATRIX_TO_CODE[cs.matrix.toLowerCase()]
    : undefined;
  const fullRange =
    typeof cs.fullRange === "boolean" ? cs.fullRange : undefined;
  return normalizeColorInfo({ primaries, transfer, matrix, fullRange });
}

/** 將 CICP 色彩資訊轉為 WebCodecs `VideoColorSpaceInit`（供 `VideoDecoder.configure`）。 */
export function toVideoColorSpaceInit(
  color: VideoColorInfo | null | undefined,
): VideoColorSpaceInit | undefined {
  const norm = normalizeColorInfo(color);
  if (!norm) return undefined;
  const out: Record<string, string | boolean> = {};
  if (norm.primaries !== undefined && CODE_TO_PRIMARIES[norm.primaries])
    out.primaries = CODE_TO_PRIMARIES[norm.primaries]!;
  if (norm.transfer !== undefined && CODE_TO_TRANSFER[norm.transfer])
    out.transfer = CODE_TO_TRANSFER[norm.transfer]!;
  if (norm.matrix !== undefined && CODE_TO_MATRIX[norm.matrix])
    out.matrix = CODE_TO_MATRIX[norm.matrix]!;
  if (norm.fullRange !== undefined) out.fullRange = norm.fullRange;
  return Object.keys(out).length > 0
    ? (out as unknown as VideoColorSpaceInit)
    : undefined;
}

/** 合併色彩資訊：`primary` 優先，缺省欄位依序由後續 `fallbacks` 補齊。 */
export function mergeColorInfo(
  ...sources: (VideoColorInfo | null | undefined)[]
): VideoColorInfo | undefined {
  const merged: VideoColorInfo = {};
  for (const src of sources) {
    const norm = normalizeColorInfo(src);
    if (!norm) continue;
    if (merged.primaries === undefined && norm.primaries !== undefined)
      merged.primaries = norm.primaries;
    if (merged.transfer === undefined && norm.transfer !== undefined)
      merged.transfer = norm.transfer;
    if (merged.matrix === undefined && norm.matrix !== undefined)
      merged.matrix = norm.matrix;
    if (merged.fullRange === undefined && norm.fullRange !== undefined)
      merged.fullRange = norm.fullRange;
  }
  return normalizeColorInfo(merged) ?? undefined;
}

export function sameColorInfo(
  a: VideoColorInfo | null | undefined,
  b: VideoColorInfo | null | undefined,
): boolean {
  const na = normalizeColorInfo(a);
  const nb = normalizeColorInfo(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.primaries === nb.primaries &&
    na.transfer === nb.transfer &&
    na.matrix === nb.matrix &&
    na.fullRange === nb.fullRange
  );
}
