/**
 * 把拆檔結果組成輸出時間軸（附錄 B §3），供片段表與封裝使用。驗證不過就回原因，
 * 該片源停用第一、二層（第三層照常）。
 */
import {
  findEntries,
  firstEntryInTime,
  leadingPictures,
  type VideoCodec,
} from "./entries";
import {
  audioRange,
  commonInterval,
  packagingOffsetSeconds,
  videoRange,
  type CommonInterval,
} from "./interval";
import { deriveMkvDts, mkvAudioTimeline } from "./mkv";
import { mp4AudioTimeline, mp4VideoTimeline } from "./mp4";
import type {
  EditEntry,
  SourceSample,
  TimedSample,
  TimelineResult,
} from "./types";

export interface VideoInput {
  codec: VideoCodec;
  /** NAL 長度欄位位元組數（選填；保留欄位供呼叫端相容，分析階段不讀影格 payload）。 */
  lengthSize?: 1 | 2 | 4;
  timescale: number;
  samples: readonly SourceSample[];
  /** 保留欄位供呼叫端相容；分析階段直接採用容器 `sample.key`，不逐格讀檔。 */
  sampleData?: (index: number) => Promise<Uint8Array>;
}

export interface AudioInput {
  timescale: number;
  samples: readonly SourceSample[];
  /** 一個 audio frame 的時長（tick），取第一個 sample 的時長。 */
  frameTicks: number;
}

export interface Timeline {
  video: { timescale: number; samples: TimedSample[]; entries: number[] };
  audio: { timescale: number; samples: TimedSample[] } | null;
  interval: CommonInterval;
  /** 封裝位移（整數秒）。 */
  offset: number;
}

function finish(
  video: { timescale: number; samples: TimedSample[] },
  /** MP4 影像 edit 的終點（輸出 tick）；沒有 edit 或 MKV 為 null。 */
  videoEditEnd: number | null,
  entries: number[],
  audio: {
    timescale: number;
    samples: TimedSample[];
    editStart: number | null;
    editEnd: number | null;
    frameTicks: number;
  } | null,
): TimelineResult<{ timeline: Timeline }> {
  if (entries.length === 0) return { ok: false, reason: "no-entry" };
  // 長片有幾十萬個 sample：用迴圈，不用展開參數（會超過呼叫堆疊）。
  let minPts = Infinity;
  for (const s of video.samples) {
    if (s.pts < minPts) minPts = s.pts;
    // trun v1 的 composition offset 是 32 位元有號數（附錄 B §5）。
    if (!fitsInt32(s.pts - s.dts))
      return { ok: false, reason: "cts-offset-range" };
  }
  if (
    !firstEntryInTime(
      entries.map((i) => video.samples[i]!.pts),
      minPts,
      video.timescale,
    )
  )
    return { ok: false, reason: "no-entry-in-10s" };
  const vRange = videoRange(
    video.samples,
    entries[0]!,
    video.timescale,
    videoEditEnd,
  );
  const aRange = audio
    ? audioRange(audio.samples, audio.timescale, audio.editStart, audio.editEnd)
    : null;
  // 音軌同樣要放得進 trun v1 的 32 位元有號 composition offset。
  if (audio?.samples.some((x) => !fitsInt32(x.pts - x.dts)))
    return { ok: false, reason: "cts-offset-range" };
  const interval = commonInterval(
    vRange,
    aRange,
    audio ? audio.frameTicks / audio.timescale : 0,
  );
  if (!interval.ok) return interval;
  const tracks = [{ samples: video.samples, timescale: video.timescale }];
  if (audio)
    tracks.push({ samples: audio.samples, timescale: audio.timescale });
  return {
    ok: true,
    timeline: {
      // 封裝的同步旗標以驗證過的入口為準（容器沒標成 key 的無前導 CRA 也是入口；
      // 帶前導畫面的 IRAP 不是）。
      video: {
        ...video,
        samples: markEntries(video.samples, entries),
        entries,
      },
      audio: audio
        ? { timescale: audio.timescale, samples: audio.samples }
        : null,
      interval: interval.interval,
      offset: packagingOffsetSeconds(tracks),
    },
  };
}

export async function analyzeMp4(
  video: VideoInput & { edits: readonly EditEntry[]; movieTimescale: number },
  audio: (AudioInput & { edits: readonly EditEntry[] }) | null,
  movieTimescale: number,
): Promise<TimelineResult<{ timeline: Timeline }>> {
  const marks = video.samples.map((s) => ({
    pts: s.cts,
    candidate: s.key,
  }));
  const entries = findEntries(marks, video.codec);
  if (entries.length === 0) return { ok: false, reason: "no-entry" };
  const leading = leadingPictures(marks, entries[0]!);
  const v = mp4VideoTimeline(
    video.samples,
    video.edits,
    movieTimescale,
    video.timescale,
    video.samples[entries[0]!]!.cts,
    (i) => leading.has(i),
  );
  if (!v.ok) return v;
  let a = null;
  if (audio) {
    const timed = mp4AudioTimeline(
      audio.samples,
      audio.edits,
      movieTimescale,
      audio.timescale,
    );
    if (!timed.ok) return timed;
    a = {
      timescale: audio.timescale,
      samples: timed.samples,
      editStart: audio.edits.length > 0 ? timed.editStart : null,
      editEnd: timed.editEnd,
      frameTicks: audio.frameTicks,
    };
  }
  return finish(
    { timescale: video.timescale, samples: v.samples },
    video.edits.length > 0 ? v.editEnd : null,
    entries,
    a,
  );
}

export async function analyzeMkv(
  video: VideoInput & { defaultDuration: number; ticksPerMs: number },
  audio: AudioInput | null,
): Promise<TimelineResult<{ timeline: Timeline }>> {
  const v = deriveMkvDts(video.samples, {
    ticksPerMs: video.ticksPerMs,
    defaultDuration: video.defaultDuration,
  });
  if (!v.ok) return v;
  const entries = findEntries(
    v.samples.map((s) => ({ pts: s.pts, candidate: s.key })),
    video.codec,
  );
  let a = null;
  if (audio) {
    const timed = mkvAudioTimeline(audio.samples, audio.frameTicks);
    if (!timed.ok) return timed;
    a = {
      timescale: audio.timescale,
      samples: timed.samples,
      editStart: null,
      editEnd: null,
      frameTicks: audio.frameTicks,
    };
  }
  return finish(
    { timescale: video.timescale, samples: v.samples },
    null,
    entries,
    a,
  );
}

/** trun v1 的 composition offset 是 32 位元有號數：[−2^31, 2^31 − 1]。 */
const fitsInt32 = (value: number) =>
  value >= -0x80000000 && value <= 0x7fffffff;

function markEntries(
  samples: TimedSample[],
  entries: readonly number[],
): TimedSample[] {
  const set = new Set(entries);
  return samples.map((s, i) =>
    s.key === set.has(i) ? s : { ...s, key: set.has(i) },
  );
}

/** avcC／hvcC 的 NAL 長度欄位位元組數。 */
export function nalLengthSize(
  codec: VideoCodec,
  config: Uint8Array,
): 1 | 2 | 4 {
  const byte = codec === "avc" ? config[4] : config[21];
  const size = ((byte ?? 3) & 3) + 1;
  if (size === 3) throw new RangeError("NAL 長度欄位不支援 3 bytes");
  return size as 1 | 2 | 4;
}
