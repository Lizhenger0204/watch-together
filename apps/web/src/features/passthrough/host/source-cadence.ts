import type { MkvTrackScan } from "../timeline/mkv-reader";
import type { TimedSample } from "../timeline/types";

export function sourceFrameRate(
  video: { timescale: number; samples: readonly TimedSample[] },
  mkv?: Pick<MkvTrackScan, "timestampScaleNs" | "defaultDurationNs">,
): number {
  const { timescale, samples } = video;
  if (samples.length === 0) return 0;
  if (!mkv) {
    const ticks = samples.reduce((sum, sample) => sum + sample.duration, 0);
    return (samples.length * timescale) / ticks;
  }
  let start = Infinity;
  let end = -Infinity;
  for (const { pts } of samples) {
    start = Math.min(start, pts);
    end = Math.max(end, pts);
  }
  const intervals = samples.length - 1;
  const spanNs = ((end - start) * 1e9) / timescale;
  // 容器時間戳的量化，加上轉成樣本 tick 時兩端合計最多一個 tick。
  const precisionNs =
    Math.max(mkv.timestampScaleNs, 1e9 / timescale) +
    (timescale > 1000 ? 1e9 / timescale : 0);
  const duration = mkv.defaultDurationNs;
  if (
    duration !== null &&
    duration > 0 &&
    Math.abs(spanNs - duration * intervals) <= precisionNs + intervals
  ) {
    const rate = 1e9 / duration;
    const integral = Math.round(rate);
    return Math.abs(1e9 / integral - duration) <= 1 ? integral : rate;
  }
  const shortestSpanNs = spanNs - precisionNs;
  return shortestSpanNs > 0 ? (intervals * 1e9) / shortestSpanNs : Infinity;
}
