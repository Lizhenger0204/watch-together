import type { MkvSampleRef, MkvTrackScan } from "../timeline/mkv-reader";
import type { TimedSample } from "../timeline/types";

type MkvTiming = Pick<
  MkvTrackScan,
  "timestampScaleNs" | "defaultDurationNs"
> & {
  samples: readonly Pick<MkvSampleRef, "pts" | "timestampAnchor">[];
};

export function sourceFrameRate(
  video: { timescale: number; samples: readonly TimedSample[] },
  mkv?: MkvTiming,
): number {
  const { timescale, samples } = video;
  if (samples.length === 0) return 0;
  if (!mkv) {
    const ticks = samples.reduce((sum, sample) => sum + sample.duration, 0);
    return (samples.length * timescale) / ticks;
  }
  // B 幀在檔案中依解碼順序排列。中間的 laced 影格只計序號，不驗證宣告值。
  const ordered = [...mkv.samples].sort((a, b) => a.pts - b.pts);
  const nsPerTick = 1e9 / timescale;
  const origin = ordered[0]!.pts;
  const duration = mkv.defaultDurationNs;
  const precisionNs =
    Math.max(mkv.timestampScaleNs, nsPerTick) +
    (timescale > 1000 ? nsPerTick : 0);
  let first = -1;
  let last = -1;
  let anchors = 0;
  let minError = Infinity;
  let maxError = -Infinity;
  for (const [index, { pts, timestampAnchor }] of ordered.entries()) {
    if (!timestampAnchor) continue;
    if (first < 0) first = index;
    last = index;
    anchors++;
    const error = (pts - origin) * nsPerTick - index * (duration ?? 0);
    minError = Math.min(minError, error);
    maxError = Math.max(maxError, error);
  }
  const intervals = last - first;
  if (intervals <= 0) return Infinity;
  const shortestSpanNs =
    (ordered[last]!.pts - ordered[first]!.pts) * nsPerTick - precisionNs;
  const upper =
    shortestSpanNs > 0 ? (intervals * 1e9) / shortestSpanNs : Infinity;
  if (
    duration !== null &&
    duration > 0 &&
    anchors >= 3 &&
    maxError - minError <= precisionNs + intervals
  ) {
    const rate = 1e9 / duration;
    if (upper <= rate * 1.001) {
      const integral = Math.round(rate);
      return Math.abs(1e9 / integral - duration) <= 1 ? integral : rate;
    }
  }
  return upper;
}
