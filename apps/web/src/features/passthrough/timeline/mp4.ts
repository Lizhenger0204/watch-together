/**
 * MP4／MOV 的輸出時間軸（附錄 B §3）：`輸出 PTS = CTS − M + E`、`輸出 DTS = DTS − M + E`。
 *
 * 只支援「沒有 edit」或「一段 media edit，前面可有一段空白」，`media_rate = 1`。
 * 影像 edit 只能平移，加上片尾 ≤ 1 秒的裁切；音訊只可裁開頭的 priming 與結尾不足一格的部分。
 * 段長以 movie timescale 記錄，邊界比較容許 < 1 個 movie tick 的捨入誤差。
 * 驗證不過就回 `ok: false`，該片源停用第一、二層。
 */
import type {
  EditEntry,
  SourceSample,
  TimedSample,
  TimelineResult,
} from "./types";

/** 影像 edit 可裁掉的片尾上限（秒，附錄 B §3，BUG-015）。 */
export const MAX_VIDEO_TAIL_TRIM_SECONDS = 1;

export interface Mp4TrackTimeline {
  samples: TimedSample[];
  /** 套用 edit 後的有效區間（tick，輸出時間軸）。 */
  editStart: number;
  /** null = edit 沒有限定終點（沒有 edit，或 segment_duration 為 0）。 */
  editEnd: number | null;
}

interface ParsedEdit {
  /** 空白段長度 E（track tick）。 */
  empty: number;
  /** media_time M（track tick）。 */
  mediaTime: number;
  /** 段長 U（track tick）；null = 到片尾。 */
  length: number | null;
}

function toTrackTicks(
  movieTicks: number,
  movieTimescale: number,
  trackTimescale: number,
): number | null {
  const scaled = (movieTicks * trackTimescale) / movieTimescale;
  // 以容器 timescale 精確比較，不留容差：無法整除就不支援。
  return Number.isInteger(scaled) ? scaled : null;
}

export function parseEditList(
  edits: readonly EditEntry[],
  movieTimescale: number,
  trackTimescale: number,
): TimelineResult<{ edit: ParsedEdit }> {
  if (edits.length === 0)
    return { ok: true, edit: { empty: 0, mediaTime: 0, length: null } };
  let empty = 0;
  let rest = edits;
  if (rest[0]!.mediaTime === -1) {
    const ticks = toTrackTicks(
      rest[0]!.segmentDuration,
      movieTimescale,
      trackTimescale,
    );
    if (ticks === null) return { ok: false, reason: "edit-empty-not-integer" };
    empty = ticks;
    rest = rest.slice(1);
  }
  if (rest.length !== 1) return { ok: false, reason: "edit-multiple" };
  const media = rest[0]!;
  if (media.mediaTime < 0) return { ok: false, reason: "edit-empty-middle" };
  if (media.mediaRate !== 1) return { ok: false, reason: "edit-rate" };
  let length: number | null = null;
  // 段長只用來比較邊界與算終點，可以不是整數 tick（例如 44.1 kHz 的 1001 ms）；
  // 起點空白段要拿來平移時間戳，必須是整數 tick。
  if (media.segmentDuration > 0)
    length = (media.segmentDuration * trackTimescale) / movieTimescale;
  return { ok: true, edit: { empty, mediaTime: media.mediaTime, length } };
}

function shiftSamples(
  samples: readonly SourceSample[],
  shift: number,
): TimelineResult<{ samples: TimedSample[] }> {
  const out: TimedSample[] = [];
  for (const [i, sample] of samples.entries()) {
    if (sample.dts === null || sample.duration === null)
      return { ok: false, reason: "mp4-missing-timing" };
    if (sample.duration <= 0) return { ok: false, reason: "mp4-zero-duration" };
    const next = samples[i + 1];
    if (next && next.dts !== null && next.dts !== sample.dts + sample.duration)
      return { ok: false, reason: "mp4-dts-gap" };
    out.push({
      dts: sample.dts + shift,
      pts: sample.cts + shift,
      duration: sample.duration,
      size: sample.size,
      key: sample.key,
    });
  }
  return { ok: true, samples: out };
}

/**
 * 影像：`firstEntryPts` 是第一個可用入口在**套用 edit 前**的 CTS（由 entries.ts 算出）。
 * edit 起點必須正好等於它；起點之前只允許該入口的前導畫面（它們本來就不會被當成入口）。
 * edit 終點之後只允許裁掉片尾 ≤ `MAX_VIDEO_TAIL_TRIM_SECONDS`，被裁的畫面照樣送出。
 */
export function mp4VideoTimeline(
  samples: readonly SourceSample[],
  edits: readonly EditEntry[],
  movieTimescale: number,
  trackTimescale: number,
  firstEntryCts: number,
  isLeadingOfFirstEntry: (decodeIndex: number) => boolean,
): TimelineResult<Mp4TrackTimeline> {
  const parsed = parseEditList(edits, movieTimescale, trackTimescale);
  if (!parsed.ok) return parsed;
  const { empty, mediaTime, length } = parsed.edit;
  if (edits.length > 0 && mediaTime !== firstEntryCts)
    return { ok: false, reason: "edit-video-start" };
  const end = length === null ? null : mediaTime + length;
  let mediaEnd = -Infinity;
  for (const [i, sample] of samples.entries()) {
    if (sample.cts < mediaTime) {
      if (edits.length > 0 && !isLeadingOfFirstEntry(i))
        return { ok: false, reason: "edit-video-trims-frame" };
      continue;
    }
    mediaEnd = Math.max(mediaEnd, sample.cts + (sample.duration ?? 0));
  }
  // 片尾被 edit 裁掉的畫面照樣送出（影像不設 appendWindowEnd），只限制裁掉的長度；
  // 例如錄影在一組 B 幀中途停止，最後一格 P 的呈現結束超過以解碼長度寫成的 edit 終點。
  if (
    end !== null &&
    mediaEnd - end > MAX_VIDEO_TAIL_TRIM_SECONDS * trackTimescale
  )
    return { ok: false, reason: "edit-video-trims-tail" };
  const shifted = shiftSamples(samples, empty - mediaTime);
  if (!shifted.ok) return shifted;
  return {
    ok: true,
    samples: shifted.samples,
    editStart: empty,
    editEnd: end === null ? null : empty + (length ?? 0),
  };
}

/** 音訊：edit 只可裁掉開頭（priming）與結尾不足一個 audio frame 的部分。 */
export function mp4AudioTimeline(
  samples: readonly SourceSample[],
  edits: readonly EditEntry[],
  movieTimescale: number,
  trackTimescale: number,
): TimelineResult<Mp4TrackTimeline> {
  const parsed = parseEditList(edits, movieTimescale, trackTimescale);
  if (!parsed.ok) return parsed;
  const { empty, mediaTime } = parsed.edit;
  const last = samples.at(-1);
  if (!last || last.duration === null)
    return { ok: false, reason: "mp4-missing-timing" };
  const mediaEnd = last.cts + last.duration;
  // 只有真的有 edit 時才檢查起點（沒有 edit 時 M = 0，第一個 sample 本來就可能晚於 0）。
  if (edits.length > 0 && mediaTime < samples[0]!.cts)
    return { ok: false, reason: "edit-audio-start" };
  let length = parsed.edit.length;
  if (length !== null) {
    const frame = last.duration;
    // 段長以 movie tick 記錄，muxer 進位或捨去會差 < 1 個 movie tick（例如 1000 的
    // movie timescale 下 48 kHz 音訊差 16 tick），這個誤差不算超出或裁切。
    const rounding = trackTimescale / movieTimescale;
    const overshoot = mediaTime + length - mediaEnd;
    if (overshoot >= rounding)
      return { ok: false, reason: "edit-audio-past-end" };
    if (overshoot > 0) length = mediaEnd - mediaTime;
    if (mediaEnd - (mediaTime + length) >= frame + rounding)
      return { ok: false, reason: "edit-audio-trims-tail" };
  }
  const shifted = shiftSamples(samples, empty - mediaTime);
  if (!shifted.ok) return shifted;
  return {
    ok: true,
    samples: shifted.samples,
    editStart: empty,
    editEnd: length === null ? null : empty + length,
  };
}
