/**
 * 影音共同有效區間與封裝位移（附錄 B §3）。
 */
import type { TimedSample } from "./types";

export interface TrackRange {
  /** 秒（輸出時間軸）。 */
  start: number;
  end: number;
}

export interface CommonInterval {
  start: number;
  end: number;
  audioStart?: number;
  audioEnd?: number;
}

/**
 * 影像：第一個入口的 PTS 到最後一個 sample 的呈現結束；MP4 edit 有終點時取兩者較小值
 * （片尾被 edit 裁掉的畫面仍會送出，但不算進有效區間）。
 */
export function videoRange(
  samples: readonly TimedSample[],
  firstEntry: number,
  timescale: number,
  editEnd: number | null = null,
): TrackRange {
  let end = -Infinity;
  for (const s of samples) end = Math.max(end, s.pts + s.duration);
  if (editEnd !== null) end = Math.min(end, editEnd);
  return { start: samples[firstEntry]!.pts / timescale, end: end / timescale };
}

/** 音訊：套用 edit 後的有效範圍（沒有 edit 時是全部 sample）。 */
export function audioRange(
  samples: readonly TimedSample[],
  timescale: number,
  editStart: number | null,
  editEnd: number | null,
): TrackRange {
  const first = samples[0]!;
  const last = samples.at(-1)!;
  const start = editStart ?? first.pts;
  const end = editEnd ?? last.pts + last.duration;
  return { start: start / timescale, end: end / timescale };
}

/** 影音起點或終點可容忍的最大差距（秒，附錄 B §3、passthrough.md §1）。 */
export const MAX_INTERVAL_MISMATCH_SECONDS = 1;

/**
 * 兩軌頭尾各差 ≤ 1 秒（至少 1 個 audio frame），取共同區間 `[max(vStart, aStart), min(vEnd, aEnd))`
 * 並以音訊 `appendWindow` 裁齊頭尾；超過 1 秒或無重疊區間才停用第一、二層。
 */
export function commonInterval(
  video: TrackRange,
  audio: TrackRange | null,
  audioFrameSeconds: number,
): { ok: true; interval: CommonInterval } | { ok: false; reason: string } {
  if (!audio)
    return { ok: true, interval: { start: video.start, end: video.end } };
  const tolerance =
    Math.max(audioFrameSeconds, MAX_INTERVAL_MISMATCH_SECONDS) + 1e-9;
  if (Math.abs(video.start - audio.start) > tolerance)
    return { ok: false, reason: "interval-start-mismatch" };
  if (Math.abs(video.end - audio.end) > tolerance)
    return { ok: false, reason: "interval-end-mismatch" };
  const start = Math.max(video.start, audio.start);
  const end = Math.min(video.end, audio.end);
  if (end <= start) return { ok: false, reason: "interval-empty" };
  return {
    ok: true,
    interval: {
      start,
      end,
      audioStart: start,
      audioEnd: end,
    },
  };
}

/**
 * 封裝位移 `O`（秒，整數）：`O ≥ −全片最小輸出 DTS`。取整數秒，所以在任何 timescale
 * 都能精確表示，兩軌共用同一個值（收看端每個 SourceBuffer 設 `timestampOffset = −O`）。
 */
export function packagingOffsetSeconds(
  tracks: readonly { samples: readonly TimedSample[]; timescale: number }[],
): number {
  let min = 0;
  for (const { samples, timescale } of tracks) {
    for (const s of samples)
      min = Math.min(min, s.dts / timescale, s.pts / timescale);
  }
  return Math.max(0, Math.ceil(-min));
}
