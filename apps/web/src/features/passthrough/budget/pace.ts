/**
 * 送出配速：雙水位（附錄 C §4 條件 1；使用者決定 2026-12-02，類似 Twitch）。
 *
 * - 超前量低於下限 `min(10 秒, LEAD_S)`：快速補，用預算上限送（單條 `pt-data` ≤ 100 Mbps）；
 *   回到下限 + 1 秒以上才離開。還沒有 status 時當 0。
 * - 介於下限與上限之間：依時段局部位元率 `b_k` 的 1.0 倍送。
 * - 達到上限 `LEAD_S`：暫停送，等收看端播掉一些。
 * - 起播通常要先有 4 秒超前量（附錄 C §2、§3）。
 */
import {
  LEAD_BYTES_DEFAULT,
  leadSeconds,
  MAX_SEGMENT_BYTES,
} from "../protocol/constants";
import type { SegRow } from "../segment/segtable";

/**
 * 單條 SCTP DataChannel 的實務送出上限（bit/s）：Chrome 的 dcsctp 一次灌入 > 200 Mbps 會觸發
 * 掉包與 RTO 指數退避（實測停頓 9 秒以上），連帶把共用的 `pt-ctl` 鎖死（BUG-005）。快速補也不超過它。
 */
export const MAX_CHANNEL_RATE_BPS = 100_000_000;

export const PACE = {
  /** 下限的上界（秒），實際為 `min(10, LEAD_S)`。 */
  lowMaxS: 10,
  /** 回到下限 + 這麼多秒才離開快速補，避免來回切換。 */
  exitMarginS: 1,
  /** 起播門檻範圍（秒）。 */
  startS: 4,
  minStartS: 1,
} as const;

export type PaceMode = "fill" | "steady" | "pause";

/** 上限 `LEAD_S = min(20, LEAD_BYTES × 8 / b)`。 */
export function aheadHigh(
  bitrateBps: number,
  leadBytes = LEAD_BYTES_DEFAULT,
): number {
  return leadSeconds(leadBytes, bitrateBps);
}

/** 下限 `min(10 秒, LEAD_S)`。 */
export function aheadLow(
  bitrateBps: number,
  leadBytes = LEAD_BYTES_DEFAULT,
): number {
  return Math.min(PACE.lowMaxS, aheadHigh(bitrateBps, leadBytes));
}

/**
 * 起播門檻（秒）：保留 10% 超前空間給整段附加及 VBR 波動（附錄 C §2）。
 */
export function startBufferSeconds(
  bitrateBps: number,
  leadBytes = LEAD_BYTES_DEFAULT,
): number {
  if (!(bitrateBps > 0)) return PACE.startS;
  return Math.min(
    PACE.startS,
    Math.max(PACE.minStartS, (leadBytes * 8 * 0.9) / bitrateBps),
  );
}

export function fitsMinimumStartBuffer(
  bitrateBps: number,
  leadBytes: number,
  remainingSeconds: number,
): boolean {
  const seconds = Math.min(PACE.minStartS, remainingSeconds);
  return (bitrateBps * seconds) / 8 <= leadBytes + MAX_SEGMENT_BYTES;
}

/** 依收看端回報的超前量（秒，未知當 0）與目前模式決定下一個模式。 */
export function paceMode(
  aheadSeconds: number | null | undefined,
  previous: PaceMode,
  low: number,
  high: number,
): PaceMode {
  const ahead = aheadSeconds ?? 0;
  if (ahead >= high) return "pause";
  if (ahead < low) return "fill";
  if (previous === "fill" && ahead < Math.min(low + PACE.exitMarginS, high))
    return "fill";
  return "steady";
}

/**
 * 時段的局部位元率 `b_k`（bit/s）。`bytes[0]` 是影像段、`bytes[1]` 是音訊段（無聲片省略）；
 * 影像段大小未知（`undefined` 或 ≤ 0）時退回 `fallbackBps`。音訊段 0 位元組是合法的（該時段沒有音訊）。
 */
export function slotBitrate(
  row: SegRow | undefined,
  bytes: readonly (number | undefined)[],
  fallbackBps: number,
): number {
  if (!row) return fallbackBps;
  const seconds = row[1] - row[0];
  const video = bytes[0];
  if (!(seconds > 0) || video === undefined || !(video > 0)) return fallbackBps;
  let total = video;
  for (let i = 1; i < bytes.length; i++) total += Math.max(0, bytes[i] ?? 0);
  return (total * 8) / seconds;
}

/** 依片段表與每軌大小查表算 `b_k`；`index === null`（INIT）時用平均位元率。 */
export function indexBitrate(
  rows: readonly SegRow[],
  index: number | null,
  tracks: readonly (0 | 1)[],
  size: (track: 0 | 1, index: number) => number | undefined,
  fallbackBps: number,
): number {
  if (index === null) return fallbackBps;
  const bytes: (number | undefined)[] = [];
  for (const track of tracks) bytes[track] = size(track, index);
  return slotBitrate(rows[index], bytes, fallbackBps);
}
