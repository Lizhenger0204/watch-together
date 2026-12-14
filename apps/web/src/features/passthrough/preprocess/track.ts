/**
 * 將預處理輸出組裝成第二層專用的 `SourceModel` 並執行一致性檢查
 *（docs/specs/passthrough-preprocess.md §3）。
 */
import type { ColorSpaceLike, VideoColorInfo } from "../fmp4/color";
import type { SourceModel } from "../host/source-model";
import type { TimedSample } from "../timeline/types";
import { resolveEncodedColor } from "../transcode/frame-encode";
import { copyDescription } from "../transcode/slot-encoder-config";

export interface PreprocessChunkRecord {
  offset: number;
  size: number;
  timestampUs: number;
  key: boolean;
}

export interface PreprocessOutputMeta {
  codec: string;
  description: AllowSharedBufferSource;
  colorSpace?: ColorSpaceLike | null;
}

export function sampleTimestampUs(pts: number, timescale: number): number {
  return Math.round((pts / timescale) * 1e6);
}

/**
 * 一致性檢查（§3）：
 * 1. 輸出格數等於原片影像樣本數；
 * 2. 片段表每個影像段 `[first, first + count)` 內的 PTS 集合與原片相同。
 */
export function verifyPreprocessConsistency(
  original: SourceModel,
  outputSamples: readonly TimedSample[],
): boolean {
  const srcSamples = original.video.samples;
  if (outputSamples.length !== srcSamples.length) return false;
  for (const slice of original.plan.video) {
    const end = slice.first + slice.count;
    if (slice.first < 0 || end > outputSamples.length) return false;
    const expected: number[] = [];
    const actual: number[] = [];
    for (let i = slice.first; i < end; i++) {
      expected.push(srcSamples[i]!.pts);
      actual.push(outputSamples[i]!.pts);
    }
    expected.sort((a, b) => a - b);
    actual.sort((a, b) => a - b);
    for (let i = 0; i < expected.length; i++) {
      if (expected[i] !== actual[i]) return false;
    }
  }
  return true;
}

/** 依編碼器輸出的微秒時間戳對回原片的精確整數 `pts`／`duration`（避免 timescale 換算捨入誤差）。 */
function mapOutputSamples(
  original: SourceModel,
  records: readonly PreprocessChunkRecord[],
): TimedSample[] | null {
  const { samples: srcSamples, timescale } = original.video;
  if (records.length !== srcSamples.length) return null;
  const buckets = new Map<number, { pts: number; duration: number }[]>();
  for (const s of srcSamples) {
    const us = sampleTimestampUs(s.pts, timescale);
    let list = buckets.get(us);
    if (!list) {
      list = [];
      buckets.set(us, list);
    }
    list.push({ pts: s.pts, duration: s.duration });
  }
  const out: TimedSample[] = [];
  for (const rec of records) {
    const list = buckets.get(rec.timestampUs);
    const matched = list?.shift();
    if (!matched) return null;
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
 * 替換 `original.video` 為 4K OPFS 預處理影像軌；`timeline`、`plan`、`audio`、`bitrate`、FPS 均沿用原片。
 * 一致性或編碼輸出不完整時回傳 null（由呼叫端視為 `transcode-preprocess` 失敗）。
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
  const description = copyDescription(opts.meta.description);
  if (description.byteLength === 0 || !opts.meta.codec) return null;
  const samples = mapOutputSamples(original, opts.records);
  if (!samples || !verifyPreprocessConsistency(original, samples)) return null;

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
    video: {
      ...original.video,
      samples,
      entries,
      entry: {
        kind: "video",
        format: "avc1",
        width: opts.width,
        height: opts.height,
        config: description,
        ...(color ? { color } : {}),
      },
      mime: `video/mp4; codecs="${opts.meta.codec}"`,
      readSlice,
    },
  };
}
