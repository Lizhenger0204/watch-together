/**
 * 入口（可隨機進入的影格，附錄 B §3）。
 *
 * - H.264 只用 IDR（NAL type 5），且後面不可有 PTS 早於入口的前導畫面。
 * - HEVC 的 IDR、BLA、CRA（NAL 16～21）一律視為可用入口（含帶 RASL／RADL 的 open-GOP CRA）；
 *   解碼器自 CRA 切入時會自動略過無法解碼的 RASL，影像緩衝自 CRA 的 PTS 起算。
 * - 片源開頭 10 秒內找不到可用入口就停用第一、二層。
 */
export type VideoCodec = "avc" | "hevc";

export const MAX_ENTRY_GAP_SECONDS = 10;

/** 解析 length-prefixed（avcC／hvcC 格式）的 NAL unit type。 */
export function nalUnitTypes(
  data: Uint8Array,
  lengthSize: 1 | 2 | 4,
  codec: VideoCodec,
): number[] | null {
  const types: number[] = [];
  let offset = 0;
  while (offset < data.byteLength) {
    if (offset + lengthSize > data.byteLength) return null;
    let length = 0;
    for (let i = 0; i < lengthSize; i++)
      length = length * 256 + data[offset + i]!;
    offset += lengthSize;
    if (length === 0 || offset + length > data.byteLength) return null;
    const first = data[offset]!;
    types.push(codec === "avc" ? first & 0x1f : (first >> 1) & 0x3f);
    offset += length;
  }
  return types;
}

/** 依 NAL 判斷是不是入口候選（尚未檢查前導畫面）。 */
export function isRandomAccessCandidate(
  types: readonly number[],
  codec: VideoCodec,
) {
  if (codec === "avc") return types.includes(5);
  // HEVC slice NAL：0～21；IRAP 是 16～21。以第一個 slice 為準。
  const slice = types.find((t) => t <= 21);
  return slice !== undefined && slice >= 16 && slice <= 21;
}

export interface EntrySample {
  pts: number;
  candidate: boolean;
}

/**
 * 依解碼順序回傳入口的 sample 編號。
 * - H.264：候選之後到下一個候選之前若有 PTS 早於候選的 sample（前導畫面），不可當入口。
 * - HEVC：IRAP（含帶 RASL 的 CRA 與帶 RADL 的 IDR）全部視為入口（附錄 B §3）。
 */
export function findEntries(
  samples: readonly EntrySample[],
  codec: VideoCodec = "avc",
): number[] {
  const entries: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (!samples[i]!.candidate) continue;
    if (codec === "hevc") {
      entries.push(i);
      continue;
    }
    const pts = samples[i]!.pts;
    let leading = false;
    for (let j = i + 1; j < samples.length && !samples[j]!.candidate; j++) {
      if (samples[j]!.pts < pts) {
        leading = true;
        break;
      }
    }
    if (!leading) entries.push(i);
  }
  return entries;
}

/** 前導畫面：解碼順序在 `entry` 之後、PTS 早於它（到下一個候選為止）。 */
export function leadingPictures(
  samples: readonly EntrySample[],
  entry: number,
): Set<number> {
  const out = new Set<number>();
  const pts = samples[entry]!.pts;
  for (let j = entry + 1; j < samples.length && !samples[j]!.candidate; j++) {
    if (samples[j]!.pts < pts) out.add(j);
  }
  return out;
}

/**
 * 「片源在 10 秒內找不到可用入口就停用」：第一個入口距片頭不超過 10 秒。
 * 之後入口之間的間距不在這裡擋：太遠的入口由附錄 C §3 的估計（> 10 秒就降層）處理，
 * 否則常見的 x264 預設（keyint 250、23.976 fps ≈ 10.4 秒）整支片都會被停用。
 */
export function firstEntryInTime(
  entryPts: readonly number[],
  startPts: number,
  timescale: number,
): boolean {
  const first = entryPts[0];
  return (
    first !== undefined && first - startPts <= MAX_ENTRY_GAP_SECONDS * timescale
  );
}
