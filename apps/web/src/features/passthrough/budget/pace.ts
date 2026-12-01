/**
 * 送出配速：跟著片子走＋小幅追趕（附錄 C §4 條件 1；使用者決定 2026-12-02）。
 *
 * - `b_k`：這塊所屬時段 k 的局部位元率 = 該時段實際選用軌的片段位元組合計 × 8 ÷ 時段長。
 *   INIT、時段長 ≤ 0、或影像段大小未知（第二層還沒轉出）時用該層平均位元率 `b`。
 * - `f`：收看端最新 `aheadSeconds` 低於目標超前量 `min(10 秒, LEAD_S)`（含還沒有 status）時 1.05，否則 1.0。
 * - `rate = min(f × b_k, 上限, 100 Mbps)`；上限與 100 Mbps 由 `DataSender` 套用。
 */
import { LEAD_BYTES_DEFAULT, leadSeconds } from "../protocol/constants";
import type { SegRow } from "../segment/segtable";

export const PACE = {
  steady: 1,
  catchup: 1.05,
  /** 目標超前量的上限（秒），實際為 `min(10, LEAD_S)`。 */
  aheadTargetMaxS: 10,
} as const;

/** 目標超前量 `A* = min(10 秒, LEAD_S)`。 */
export function aheadTarget(
  bitrateBps: number,
  leadBytes = LEAD_BYTES_DEFAULT,
): number {
  return Math.min(PACE.aheadTargetMaxS, leadSeconds(leadBytes, bitrateBps));
}

/** 追趕倍數 `f`：超前量（秒）低於目標或未知時 1.05，回到目標以上就 1.0。 */
export function paceFactor(
  aheadSeconds: number | null | undefined,
  target: number,
): number {
  return aheadSeconds != null && aheadSeconds >= target
    ? PACE.steady
    : PACE.catchup;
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
