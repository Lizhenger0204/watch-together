/**
 * 將預處理輸出組裝成第二層專用的 `SourceModel`，依時間重新對應 `plan.video` 並執行一致性檢查
 *（docs/specs/passthrough-preprocess.md §3）。
 */
import type { ColorSpaceLike, VideoColorInfo } from "../fmp4/color";
import { mediaSegmentBytes } from "../fmp4/segment";
import type { SourceModel } from "../host/source-model";
import type { SegRow, TrackSlice } from "../segment/segtable";
import type { TimedSample } from "../timeline/types";
import { resolveEncodedColor } from "../transcode/frame-encode";
import { copyDescription, sameBytes } from "../transcode/slot-encoder-config";

export interface PreprocessChunkRecord {
  offset: number;
  size: number;
  timestampUs: number;
  key: boolean;
}

export interface PreprocessOutputMeta {
  codec: string;
  description: Uint8Array;
  codedWidth: number;
  codedHeight: number;
  colorSpace?: ColorSpaceLike | null;
}

export function sampleTimestampUs(pts: number, timescale: number): number {
  return Math.round((pts / timescale) * 1e6);
}

/** 每個時段的起始時間（微秒，對應 `plan.rows`）。 */
export function buildSlotBoundsUs(rows: readonly SegRow[]): number[] {
  return rows.map(([start]) => Math.round(start * 1e6));
}

/**
 * 回傳 `ptsUs` 所屬的時段索引：
 * - 早於 `rows[0].start` 回傳 `-1`（不編碼）；
 * - 第 `k` 段為 `[rows[k].start, rows[k+1].start)`；最後一段包含至影像終點。
 */
export function slotIndexForTimestampUs(
  slotStartsUs: readonly number[],
  ptsUs: number,
): number {
  if (slotStartsUs.length === 0 || ptsUs < slotStartsUs[0]!) return -1;
  let lo = 0;
  let hi = slotStartsUs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (slotStartsUs[mid]! <= ptsUs) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** 計算原片影像樣本依 PTS 落入各時段的預期格數（PTS 早於 `rows[0].start` 的不計）。 */
export function expectedSlotCounts(
  original: SourceModel,
  slotStartsUs: readonly number[],
): { counts: number[]; total: number } {
  const counts = new Array<number>(slotStartsUs.length).fill(0);
  let total = 0;
  const { samples, timescale } = original.video;
  for (const s of samples) {
    const slot = slotIndexForTimestampUs(
      slotStartsUs,
      sampleTimestampUs(s.pts, timescale),
    );
    if (slot < 0) continue;
    counts[slot]!++;
    total++;
  }
  return { counts, total };
}

/** 檢查編碼器後續回報的 `decoderConfig` 是否與第一份一致（codec、`avcC` 位元組、尺寸）。 */
export function samePreprocessDecoderConfig(
  first: PreprocessOutputMeta,
  next: {
    codec?: string;
    description?: AllowSharedBufferSource;
    codedWidth?: number;
    codedHeight?: number;
  },
): boolean {
  if (next.codec !== undefined && next.codec !== first.codec) return false;
  if (next.description !== undefined) {
    if (!sameBytes(copyDescription(next.description), first.description))
      return false;
  }
  if (next.codedWidth !== undefined && next.codedWidth !== first.codedWidth)
    return false;
  if (next.codedHeight !== undefined && next.codedHeight !== first.codedHeight)
    return false;
  return true;
}

/** 依微秒時間戳對回原片對應樣本的精確整數 `pts`／`duration`（僅含 `pts >= rows[0].start`）。 */
function mapOutputSamples(
  original: SourceModel,
  slotStartsUs: readonly number[],
  records: readonly PreprocessChunkRecord[],
): TimedSample[] | null {
  const { samples: srcSamples, timescale } = original.video;
  const buckets = new Map<number, { pts: number; duration: number }[]>();
  let expectedTotal = 0;
  for (const s of srcSamples) {
    const us = sampleTimestampUs(s.pts, timescale);
    if (slotIndexForTimestampUs(slotStartsUs, us) < 0) continue;
    expectedTotal++;
    let list = buckets.get(us);
    if (!list) {
      list = [];
      buckets.set(us, list);
    }
    list.push({ pts: s.pts, duration: s.duration });
  }
  if (records.length !== expectedTotal) return null;

  const out: TimedSample[] = [];
  let prevPts = -Infinity;
  for (const rec of records) {
    const list = buckets.get(rec.timestampUs);
    const matched = list?.shift();
    if (!matched) return null;
    // 一致性規則 1：PTS 嚴格遞增（呈現順序）。
    if (!(matched.pts > prevPts)) return null;
    prevPts = matched.pts;
    out.push({
      pts: matched.pts,
      dts: matched.pts,
      duration: matched.duration,
      size: rec.size,
      key: rec.key,
    });
  }
  return out;
}

/**
 * 替換 `original.video` 與 `original.plan.video` 為 4K OPFS 預處理影像軌與依時間重對應的切片；
 * `timeline`、`plan.rows`、`plan.audio`、`audio`、`bitrate`、FPS 均沿用原片。
 * 一致性檢查（§3）任一不符時回傳 null。
 */
export function buildPreprocessedModel(
  original: SourceModel,
  opts: {
    records: readonly PreprocessChunkRecord[];
    blob: Blob;
    totalBytes: number;
    meta: PreprocessOutputMeta | null;
    width: number;
    height: number;
    sourceFrameColor: VideoColorInfo | null;
  },
): SourceModel | null {
  if (!opts.meta || opts.blob.size !== opts.totalBytes) return null;
  if (opts.meta.description.byteLength === 0 || !opts.meta.codec) return null;

  const slotStartsUs = buildSlotBoundsUs(original.plan.rows);
  if (slotStartsUs.length === 0) return null;
  const { counts: expectedCounts } = expectedSlotCounts(original, slotStartsUs);
  const samples = mapOutputSamples(original, slotStartsUs, opts.records);
  if (!samples) return null;

  // 依時間重新對應 plan.video（§3），並核對每段格數與段首關鍵影格。
  const videoSlices: TrackSlice[] = [];
  let cursor = 0;
  for (let k = 0; k < slotStartsUs.length; k++) {
    const first = cursor;
    let payload = 0;
    while (
      cursor < samples.length &&
      slotIndexForTimestampUs(
        slotStartsUs,
        opts.records[cursor]!.timestampUs,
      ) === k
    ) {
      payload += samples[cursor]!.size;
      cursor++;
    }
    const count = cursor - first;
    // 一致性規則 4：每段格數等於原片 PTS 落在同一時段的影像樣本數。
    if (count !== expectedCounts[k]) return null;
    // 一致性規則 2：每個時段的第一格實際是關鍵影格。
    if (count > 0 && !samples[first]!.key) return null;
    videoSlices.push({
      first,
      count,
      bytes: count > 0 ? mediaSegmentBytes(count, payload) : 0,
    });
  }
  if (cursor !== samples.length) return null;

  const entries: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i]!.key) entries.push(i);
  }
  if (entries.length === 0) return null;

  const containerColor =
    original.video.entry.kind === "video"
      ? original.video.entry.color
      : undefined;
  const color = resolveEncodedColor(
    opts.meta.colorSpace,
    opts.sourceFrameColor,
    containerColor,
  );
  const { blob, records } = opts;
  const readSlice = async (first: number, count: number) => {
    if (count <= 0) return [];
    if (first < 0 || first + count > records.length) {
      throw new RangeError("預處理影像軌讀取超出範圍");
    }
    const startOffset = records[first]!.offset;
    const last = records[first + count - 1]!;
    const endOffset = last.offset + last.size;
    const bytes = new Uint8Array(
      await blob.slice(startOffset, endOffset).arrayBuffer(),
    );
    const out: Uint8Array[] = [];
    for (let i = first; i < first + count; i++) {
      const rec = records[i]!;
      const rel = rec.offset - startOffset;
      out.push(bytes.subarray(rel, rel + rec.size));
    }
    return out;
  };

  return {
    ...original,
    plan: {
      ...original.plan,
      video: videoSlices,
    },
    video: {
      ...original.video,
      samples,
      entries,
      entry: {
        kind: "video",
        format: "avc1",
        width: opts.width,
        height: opts.height,
        config: opts.meta.description.slice(),
        ...(color ? { color } : {}),
      },
      mime: `video/mp4; codecs="${opts.meta.codec}"`,
      readSlice,
    },
  };
}
