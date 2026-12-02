import type { SegRow } from "../segment/segtable";
import { TranscodeError } from "./codec-setup";

/** 配額由整條輸出時間軸決定，冷跳轉重轉同一段時也用同一個值。 */
export function frameBudgets(rows: readonly SegRow[], fps: number): number[] {
  const origin = rows[0]![0];
  const quotaAt = (seconds: number) => {
    const frames = (seconds - origin) * fps;
    return Math.floor(frames + 4 * Number.EPSILON * Math.max(1, frames));
  };
  const budgets = rows.map(([start, end]) => quotaAt(end) - quotaAt(start));
  let borrowed = 0;
  for (let i = budgets.length - 1; i >= 0; i--) {
    const quota = budgets[i]!;
    const kept = Math.max(1, quota - borrowed);
    borrowed += kept - quota;
    budgets[i] = kept;
  }
  if (borrowed > 0) throw new TranscodeError("framerate", "slot-frame-budget");
  return budgets;
}
