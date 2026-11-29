/**
 * MKV 的 DTS 推導（附錄 B §3）。MKV 只有 PTS（區塊時間），視為輸出 PTS：
 * 依解碼順序第 i 個 sample 的 `DTS_i = 全軌 PTS 由小到大排序後的第 i 個值 − D`，
 * `D` = 使前 5 個 GOP 都滿足 `DTS ≤ PTS` 的最小值。
 */
import type { SourceSample, TimedSample, TimelineResult } from "./types";

export const MAX_REORDER_DEPTH = 16;
const GOPS_FOR_DELAY = 5;

export interface MkvTimelineOptions {
  /** 1 ms 換成 tick（MKV 預設 timecode scale 1 ms 時為 1）。 */
  ticksPerMs: number;
  /** 最後一個 sample 沒有時長時用的預設值（tick，通常是 1／幀率）。 */
  defaultDuration: number;
}

export function deriveMkvDts(
  samples: readonly SourceSample[],
  { ticksPerMs, defaultDuration }: MkvTimelineOptions,
): TimelineResult<{ samples: TimedSample[]; delay: number }> {
  if (samples.length === 0) return { ok: false, reason: "mkv-empty" };
  const sorted = samples.map((s) => s.cts).sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1])
      return { ok: false, reason: "mkv-duplicate-pts" };
  }
  // 重排深度：每個 sample 在 PTS 排序中的位置與解碼順序相差不超過 16。
  const rank = new Map(sorted.map((pts, i) => [pts, i]));
  for (const [i, sample] of samples.entries()) {
    if (Math.abs(rank.get(sample.cts)! - i) > MAX_REORDER_DEPTH)
      return { ok: false, reason: "mkv-reorder-depth" };
  }
  let delay = 0;
  let gops = 0;
  for (const [i, sample] of samples.entries()) {
    if (sample.key && i > 0 && ++gops >= GOPS_FOR_DELAY) break;
    delay = Math.max(delay, sorted[i]! - sample.cts);
  }
  const out: TimedSample[] = [];
  const tolerance = ticksPerMs;
  for (const [i, sample] of samples.entries()) {
    const dts = sorted[i]! - delay;
    if (dts > sample.cts) return { ok: false, reason: "mkv-dts-after-pts" };
    const nextDts = i + 1 < samples.length ? sorted[i + 1]! - delay : null;
    let duration: number;
    if (nextDts === null) duration = sample.duration ?? defaultDuration;
    else {
      duration = nextDts - dts;
      if (
        sample.duration !== null &&
        Math.abs(sample.duration - duration) > tolerance
      )
        return { ok: false, reason: "mkv-duration-mismatch" };
    }
    if (!(duration > 0)) return { ok: false, reason: "mkv-zero-duration" };
    out.push({
      dts,
      pts: sample.cts,
      duration,
      size: sample.size,
      key: sample.key,
    });
  }
  return { ok: true, samples: out, delay };
}

/** 音訊（沒有重排）：DTS = PTS，時長取區塊時長或下一個的差。 */
export function mkvAudioTimeline(
  samples: readonly SourceSample[],
  defaultDuration: number,
): TimelineResult<{ samples: TimedSample[] }> {
  const out: TimedSample[] = [];
  for (const [i, sample] of samples.entries()) {
    const next = samples[i + 1];
    const duration = next
      ? next.cts - sample.cts
      : (sample.duration ?? defaultDuration);
    if (!(duration > 0)) return { ok: false, reason: "mkv-audio-order" };
    out.push({
      dts: sample.cts,
      pts: sample.cts,
      duration,
      size: sample.size,
      key: true,
    });
  }
  return { ok: true, samples: out };
}
