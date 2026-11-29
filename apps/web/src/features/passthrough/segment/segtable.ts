/**
 * 片段表（ADR 0007 附錄 F §3）。每個時段 `index` 有影像與音訊各一份片段（無聲片只有影像），
 * 各自封裝、各自附加。
 *
 * - 影像依解碼順序切段：遇到入口就開新段；加入下一個 sample 會超過 2 秒或 4 MiB（封裝後）時也切。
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

/**
 * 影像片段 ≤ 2 秒指的是片段表的呈現時段 `[b_i, b_{i+1})`（附錄 F §3）。依解碼時長切段時，
 * B 幀重排可能讓時段略超過 2 秒，所以超過時把切段門檻縮小一格再切，直到每一列都 ≤ 2 秒。
 */
export function planSegments(
  video: VideoInput,
  audio: AudioInput,
  maxBytes = MAX_SEGMENT_BYTES,
): SegmentPlanResult {
  const full = MAX_VIDEO_SEGMENT_SECONDS * video.timescale;
  let maxFrame = 1;
  let videoEnd = -Infinity;
  for (const s of video.samples) {
    if (s.duration > maxFrame) maxFrame = s.duration;
    videoEnd = Math.max(videoEnd, (s.pts + s.duration) / video.timescale);
  }
  for (let limit = full; limit > 0; limit -= maxFrame) {
    const result = planWithLimit(video, audio, maxBytes, limit);
    if (!result.ok) return result;
    let longest = 0;
    // 最後一列可能被較長的音軌延長；2 秒上限只看影像。
    for (const [a, b] of result.plan.rows)
      longest = Math.max(longest, Math.min(b, videoEnd) - a);
    if (longest <= MAX_VIDEO_SEGMENT_SECONDS + 1e-9) return result;
  }
  return { ok: false, reason: "segment-too-long" };
}

function planWithLimit(
  video: VideoInput,
  audio: AudioInput,
  maxBytes: number,
  cutTicks: number,
): SegmentPlanResult {
  const entrySet = new Set(video.entries);
  const start = video.entries[0];
  if (start === undefined) return { ok: false, reason: "no-entry" };
  const limitTicks = MAX_VIDEO_SEGMENT_SECONDS * video.timescale;
  const slices: TrackSlice[] = [];
  const flags: number[] = [];
  let first = start;
  let duration = 0;
  let payload = 0;
  for (let i = start; i < video.samples.length; i++) {
    const s = video.samples[i]!;
    if (mediaSegmentBytes(1, s.size) > maxBytes)
      return { ok: false, reason: "sample-too-large" };
    // 單一影格就超過 2 秒時沒辦法再切，不支援（附錄 B §2 影像片段 ≤ 2 秒，沒有例外）。
    if (s.duration > limitTicks)
      return { ok: false, reason: "sample-too-long" };
    const count = i - first;
    const cut =
      count > 0 &&
      (entrySet.has(i) ||
        duration + s.duration > cutTicks ||
        mediaSegmentBytes(count + 1, payload + s.size) > maxBytes);
    if (cut) {
      slices.push({ first, count, bytes: mediaSegmentBytes(count, payload) });
      flags.push(entrySet.has(first) ? SegFlag.entry : 0);
      first = i;
      duration = 0;
      payload = 0;
    }
    duration += s.duration;
    payload += s.size;
  }
  slices.push({
    first,
    count: video.samples.length - first,
    bytes: mediaSegmentBytes(video.samples.length - first, payload),
  });
  flags.push(entrySet.has(first) ? SegFlag.entry : 0);

  // 時段邊界：後綴最小 PTS（tick → 秒）。
  const bounds = new Array<number>(slices.length);
  let min = Infinity;
  let videoEnd = -Infinity;
  for (let k = slices.length - 1; k >= 0; k--) {
    const { first: f, count } = slices[k]!;
    for (let i = f; i < f + count; i++) {
      const s = video.samples[i]!;
      min = Math.min(min, s.pts);
      videoEnd = Math.max(videoEnd, s.pts + s.duration);
    }
    bounds[k] = min / video.timescale;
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

  const rows: SegRow[] = slices.map((_, k) => [
    bounds[k]!,
    k + 1 < slices.length ? bounds[k + 1]! : end,
    flags[k]! | (k === slices.length - 1 ? SegFlag.last : 0),
  ]);
  return { ok: true, plan: { rows, video: slices, audio: audioSlices } };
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
