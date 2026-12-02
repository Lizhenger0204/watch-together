import { overlaps, type MediaRange, type TrackId } from "../request/plan";
import { segmentAt, type SegRow } from "../segment/segtable";

type TrackBytes = (track: TrackId, index: number) => number | undefined;

export function requiredBytes(
  rows: readonly SegRow[],
  tracks: readonly TrackId[],
  range: MediaRange,
  size: TrackBytes,
): number | undefined {
  let bytes = 0;
  let end = range.from;
  for (let i = Math.max(0, segmentAt(rows, range.from)); i < rows.length; i++) {
    const row = rows[i];
    if (!row || row[0] >= range.to) break;
    if (!overlaps(row, range)) continue;
    for (const track of tracks) {
      const count = size(track, i);
      if (count === undefined) return undefined;
      bytes += count;
    }
    end = row[1];
  }
  if (end + 1e-6 >= range.to) return bytes;
}

/** MSE 逐段附加。仍在緩衝且和 E 之後重疊的段以整段計，跨多個 range 只算一次。 */
export function bufferedTrackBytes(
  rows: readonly SegRow[],
  ranges: readonly [number, number][],
  from: number,
  entry: number,
  last: number,
  size: (index: number) => number,
): number {
  let bytes = 0;
  let next = entry;
  for (const [start, to] of ranges) {
    if (to <= from) continue;
    const at = Math.max(start, from);
    for (let i = Math.max(next, segmentAt(rows, at)); i <= last; i++) {
      const row = rows[i];
      if (!row || row[0] >= to) break;
      if (!overlaps(row, { from: at, to })) continue;
      bytes += size(i);
      next = i + 1;
    }
  }
  return bytes;
}
