/**
 * 片段表（ADR 0007 附錄 F §3）。每個時段 `index` 有影像與音訊各一份片段（無聲片只有影像），
 * 各自封裝、各自附加。
 *
 * - 影像依解碼順序切段：遇到入口就開新段；加入下一個 sample 會讓解碼時長或呈現時段
 *   超過 2 秒，或封裝後超過 4 MiB 時也切。
 *   續接段可以在任何 sample 邊界切開（不必以關鍵影格開頭）。第一個入口之前的 sample 丟掉。
 * - 時段邊界 `b_i` = 第 i 段起所有影像 sample 的最小 PTS（單調不減）；入口段的 `b_i` 就是入口 PTS。
 * - 音訊依 PTS 放進 `[b_i, b_{i+1})` 的時段（第一段之前的 priming 歸第 0 段）。
 * - 任何片段（或單一 sample）封裝後超過 4 MiB 就停用該片源的第一、二層。
 */
import {
  MAX_SEGMENT_BYTES,
  MAX_VIDEO_SEGMENT_SECONDS,
} from "../protocol/constants";
import { mediaSegmentBytes } from "../fmp4/segment";
import type { TimedSample } from "../timeline/types";

export const SegFlag = { entry: 1, last: 2 } as const;

/** 片段表的一列：`[start, end, flags]`（秒，輸出時間軸）。 */
export type SegRow = [start: number, end: number, flags: number];

export interface TrackSlice {
  /** 這段在該軌樣本陣列中的範圍（解碼順序）。 */
  first: number;
  count: number;
  /** 封裝後的位元組數。 */
  bytes: number;
}

export interface SegmentPlan {
  rows: SegRow[];
  video: TrackSlice[];
  /** 無聲片為 null；有音軌時某些時段可能沒有音訊 sample（count = 0）。 */
  audio: TrackSlice[] | null;
}

export type SegmentPlanResult =
  { ok: true; plan: SegmentPlan } | { ok: false; reason: string };

function sliceBytes(
  samples: readonly TimedSample[],
  first: number,
  count: number,
) {
  let payload = 0;
  for (let i = first; i < first + count; i++) payload += samples[i]!.size;
  return mediaSegmentBytes(count, payload);
}

type VideoInput = {
  samples: readonly TimedSample[];
  timescale: number;
  entries: readonly number[];
};
type AudioInput = { samples: readonly TimedSample[]; timescale: number } | null;

export function planSegments(
  video: VideoInput,
  audio: AudioInput,
  maxBytes = MAX_SEGMENT_BYTES,
): SegmentPlanResult {
  const start = video.entries[0];
  if (start === undefined) return { ok: false, reason: "no-entry" };
  const entrySet = new Set(video.entries);
  const limitTicks = MAX_VIDEO_SEGMENT_SECONDS * video.timescale;
  const sampleCount = video.samples.length;

  // 每個候選切點的時段邊界是從該點起的最小 PTS，B 幀重排時也保持單調。
  // 最後一個切點用影像終點；較長的音軌只延長輸出列，不影響影像上限。
  const presentationTicks = new Float64Array(sampleCount + 1);
  let minPts = Infinity;
  let videoEnd = -Infinity;
  for (let i = sampleCount - 1; i >= start; i--) {
    const s = video.samples[i]!;
    minPts = Math.min(minPts, s.pts);
    videoEnd = Math.max(videoEnd, s.pts + s.duration);
    presentationTicks[i] = minPts;
  }
  presentationTicks[sampleCount] = videoEnd;

  // 入口段的邊界取入口自己的 PTS（附錄 B §3）：open-GOP HEVC 的 CRA 後面會有 PTS 更早的
  // RASL，若自 CRA 切入，瀏覽器 MSE 會丟掉 RASL，緩衝實際從 CRA.pts 起算。
  const boundTicks = (idx: number) =>
    idx < sampleCount && entrySet.has(idx)
      ? Math.max(presentationTicks[idx]!, video.samples[idx]!.pts)
      : presentationTicks[idx]!;

  const slices: TrackSlice[] = [];
  let first = start;
  let duration = 0;
  let payload = 0;
  for (let i = start; i < sampleCount; i++) {
    const s = video.samples[i]!;
    if (mediaSegmentBytes(1, s.size) > maxBytes)
      return { ok: false, reason: "sample-too-large" };
    // 單一影格就超過 2 秒時沒辦法再切，不支援（附錄 B §2 影像片段 ≤ 2 秒，沒有例外）。
    if (s.duration > limitTicks)
      return { ok: false, reason: "sample-too-long" };
    const count = i - first;
    const endTicks = boundTicks(i + 1);
    if (
      count > 0 &&
      (entrySet.has(i) ||
        duration + s.duration > limitTicks ||
        endTicks - boundTicks(first) > limitTicks ||
        mediaSegmentBytes(count + 1, payload + s.size) > maxBytes)
    ) {
      slices.push({ first, count, bytes: mediaSegmentBytes(count, payload) });
      first = i;
      duration = 0;
      payload = 0;
    }
    if (endTicks - boundTicks(first) > limitTicks)
      return { ok: false, reason: "segment-too-long" };
    duration += s.duration;
    payload += s.size;
  }
  slices.push({
    first,
    count: sampleCount - first,
    bytes: mediaSegmentBytes(sampleCount - first, payload),
  });

  const bounds: number[] = [];
  for (let k = 0; k < slices.length; k++) {
    const raw = boundTicks(slices[k]!.first) / video.timescale;
    bounds.push(k === 0 ? raw : Math.max(bounds[k - 1]!, raw));
  }
  let end = videoEnd / video.timescale;

  let audioSlices: TrackSlice[] | null = null;
  if (audio) {
    audioSlices = [];
    let cursor = 0;
    const n = audio.samples.length;
    for (let k = 0; k < slices.length; k++) {
      const next = k + 1 < slices.length ? bounds[k + 1]! : Infinity;
      const from = cursor;
      while (cursor < n && audio.samples[cursor]!.pts / audio.timescale < next)
        cursor++;
      const count = cursor - from;
      const bytes = count > 0 ? sliceBytes(audio.samples, from, count) : 0;
      if (bytes > maxBytes)
        return { ok: false, reason: "audio-segment-too-large" };
      audioSlices.push({ first: from, count, bytes });
    }
    const last = audio.samples.at(-1);
    if (last) end = Math.max(end, (last.pts + last.duration) / audio.timescale);
  }

  const rows: SegRow[] = slices.map(({ first }, k) => [
    bounds[k]!,
    k + 1 < slices.length ? bounds[k + 1]! : end,
    (entrySet.has(first) ? SegFlag.entry : 0) |
      (k === slices.length - 1 ? SegFlag.last : 0),
  ]);
  return { ok: true, plan: { rows, video: slices, audio: audioSlices } };
}

/** 包含 t 的時段序號。 */
export function segmentAt(rows: readonly SegRow[], t: number): number {
  let left = 0;
  let right = rows.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    const row = rows[middle];
    if (!row) return -1;
    if (row[0] <= t) left = middle + 1;
    else right = middle;
  }
  return left > 0 && t < rows[left - 1]![1] ? left - 1 : -1;
}

/** 給定時間 t，找所在或之前最近的入口段（附錄 C §3 的 Kp）。 */
export function entryAtOrBefore(
  rows: readonly SegRow[],
  t: number,
): number | null {
  let found: number | null = null;
  for (let k = 0; k < rows.length && rows[k]![0] <= t; k++) {
    if (rows[k]![2] & SegFlag.entry) found = k;
  }
  return found;
}

/** t 之後（嚴格大於）的第一個入口段（Kn）。 */
export function entryAfter(rows: readonly SegRow[], t: number): number | null {
  for (let k = 0; k < rows.length; k++) {
    if (rows[k]![0] > t && rows[k]![2] & SegFlag.entry) return k;
  }
  return null;
}

/** t 之後（嚴格大於）且開始時間 ≤ maxTime 的所有入口段序號（附錄 C §3）。 */
export function entriesAfter(
  rows: readonly SegRow[],
  t: number,
  maxTime: number,
): number[] {
  const out: number[] = [];
  for (let k = 0; k < rows.length; k++) {
    const start = rows[k]![0];
    if (start > maxTime) break;
    if (start > t && rows[k]![2] & SegFlag.entry) out.push(k);
  }
  return out;
}

/** 與 `[from, to)` 重疊的時段序號。 */
export function segmentsOverlapping(
  rows: readonly SegRow[],
  from: number,
  to: number,
): number[] {
  const out: number[] = [];
  for (let k = 0; k < rows.length; k++) {
    const [s, e] = rows[k]!;
    if (s < to && e > from) out.push(k);
  }
  return out;
}
