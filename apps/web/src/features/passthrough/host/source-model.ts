/**
 * 房主端拆檔：把片源 Blob 變成P2P 轉碼需要的模型（時間軸、片段表、每軌的 init 與樣本讀取）。
 *
 * - MP4／MOV：自己讀 `moov` 樣本表（附錄 B §3 需要 DTS 與 edit list），樣本資料以 `Blob.slice` 讀。
 * - MKV／WebM：用 mediabunny 讀檔頭與軌道設定，搭配單次串流 Cluster 掃描器建樣本偏移表，
 *   以 `Blob.slice` 隨機讀取（零 Cluster 記憶體常駐），DTS 依附錄 B §3 推導。
 * 驗證不過就回原因，該片源停用第二層（第三層照常）。
 */
import {
  ALL_FORMATS,
  BlobSource,
  Input,
  type InputAudioTrack,
} from "mediabunny";
import {
  aacCodecString,
  avcCodecString,
  hevcCodecString,
} from "../fmp4/codec-string";
import { fromVideoColorSpace, type VideoColorInfo } from "../fmp4/color";
import { mediaSegmentBytes } from "../fmp4/segment";
import type { TrackEntry } from "../fmp4/sample-entry";
import { planSegments, type SegmentPlan } from "../segment/segtable";
import {
  analyzeMkv,
  analyzeMp4,
  nalLengthSize,
  type Timeline,
} from "../timeline/analyze";
import type { VideoCodec } from "../timeline/entries";
import { scanMkvClusters, type MkvTrackScan } from "../timeline/mkv-reader";
import {
  parseEsds,
  parseMoov,
  readMoov,
  type Mp4TrackTable,
} from "../timeline/mp4-reader";
import { sourceFrameRate } from "./source-cadence";
import type { TimedSample } from "../timeline/types";

export interface SourceTrack {
  track: 0 | 1;
  timescale: number;
  samples: TimedSample[];
  entry: TrackEntry;
  mime: string;
  /** 依解碼順序讀第 `first` 起 `count` 個 sample 的資料。 */
  readSlice(first: number, count: number): Promise<Uint8Array[]>;
}

export interface SourceModel {
  container: "mp4" | "mkv";
  video: SourceTrack & {
    entries: number[];
    frameSeconds: number;
    /** 可信幀率、量化誤差下的上界，或未知時的 Infinity。 */
    frameRate: number;
    lastFrameSeconds: number;
  };
  audio: SourceTrack | null;
  /** 有音軌但不支援（AC-3、DTS……）時的說明；只送影像。 */
  audioNotice: string | null;
  timeline: Timeline;
  plan: SegmentPlan;
  /** 選用影音樣本的原始平均位元率（bit/s，不含容器開銷）。 */
  bitrate: number;
}

export type SourceModelResult =
  { ok: true; model: SourceModel } | { ok: false; reason: string };

const blobBytes = async (blob: Blob, start: number, end: number) =>
  new Uint8Array(await blob.slice(start, end).arrayBuffer());

function videoInfo(
  format: string,
  config: Uint8Array,
): { codec: VideoCodec; mime: string } | null {
  if (format === "avc1" || format === "avc3" || format === "avc") {
    return {
      codec: "avc",
      mime: `video/mp4; codecs="${avcCodecString(config)}"`,
    };
  }
  if (format === "hvc1" || format === "hev1" || format === "hevc") {
    // 預設封成 hev1，樣本內的參數集原樣保留（附錄 B §5）。
    return {
      codec: "hevc",
      mime: `video/mp4; codecs="${hevcCodecString(config, "hev1")}"`,
    };
  }
  return null;
}

function finish(
  container: "mp4" | "mkv",
  size: number,
  timeline: Timeline,
  video: Omit<
    SourceModel["video"],
    "samples" | "entries" | "frameSeconds" | "frameRate" | "lastFrameSeconds"
  >,
  audio: Omit<SourceTrack, "samples"> | null,
  audioNotice: string | null,
  mkv?: MkvTrackScan,
): SourceModelResult {
  const plan = planSegments(timeline.video, timeline.audio);
  if (!plan.ok) return plan;
  const durations = timeline.video.samples
    .map((s) => s.duration)
    .sort((a, b) => a - b);
  const frameSeconds =
    (durations[Math.floor(durations.length / 2)] ?? 1) /
    timeline.video.timescale;
  let lastPts = -Infinity;
  for (const s of timeline.video.samples) if (s.pts > lastPts) lastPts = s.pts;
  const lastFrameSeconds = lastPts / timeline.video.timescale;
  const seconds = Math.max(
    0.001,
    timeline.interval.end - timeline.interval.start,
  );
  // 只計實際選用的影音樣本，扣掉估算片段大小時加上的 fMP4 標頭。
  let selectedBytes = 0;
  for (const track of [plan.plan.video, plan.plan.audio ?? []]) {
    for (const slice of track) {
      if (slice.count > 0)
        selectedBytes += slice.bytes - mediaSegmentBytes(slice.count, 0);
    }
  }
  return {
    ok: true,
    model: {
      container,
      video: {
        ...video,
        samples: timeline.video.samples,
        entries: timeline.video.entries,
        frameSeconds,
        frameRate: sourceFrameRate(timeline.video, mkv),
        lastFrameSeconds,
      },
      audio:
        audio && timeline.audio
          ? { ...audio, samples: timeline.audio.samples }
          : null,
      audioNotice,
      timeline,
      plan: plan.plan,
      bitrate: Math.floor((Math.min(size, selectedBytes) * 8) / seconds),
    },
  };
}

function mp4AudioEntry(
  table: Mp4TrackTable,
): { entry: TrackEntry; mime: string } | null {
  const { format, config, channels = 2, sampleRate = 48000 } = table.entry;
  if (format === "mp4a" && config?.type === "esds") {
    const esds = parseEsds(config.data);
    if (esds.objectType === 0x40 && esds.decoderSpecificInfo) {
      const asc = esds.decoderSpecificInfo;
      return {
        entry: {
          kind: "audio",
          format: "aac",
          channels,
          sampleRate,
          audioSpecificConfig: asc,
        },
        mime: `audio/mp4; codecs="${aacCodecString(asc)}"`,
      };
    }
    if (esds.objectType === 0x6b)
      return {
        entry: { kind: "audio", format: "mp3", channels, sampleRate },
        mime: 'audio/mp4; codecs="mp4a.6B"',
      };
    return null;
  }
  if (format === "Opus" && config?.type === "dOps")
    return {
      entry: {
        kind: "audio",
        format: "opus",
        channels,
        sampleRate,
        dops: config.data,
      },
      mime: 'audio/mp4; codecs="opus"',
    };
  if (format === "fLaC" && config?.type === "dfLa")
    return {
      entry: {
        kind: "audio",
        format: "flac",
        channels,
        sampleRate,
        dfla: config.data,
      },
      mime: 'audio/mp4; codecs="flac"',
    };
  return null;
}

async function openMp4(blob: Blob): Promise<SourceModelResult> {
  const tracks = parseMoov(
    await readMoov((s, e) => blobBytes(blob, s, e), blob.size),
  );
  const v = tracks.find((t) => t.handler === "vide");
  if (!v?.entry.config) return { ok: false, reason: "no-video" };
  const info = videoInfo(v.entry.format, v.entry.config.data);
  if (!info) return { ok: false, reason: "video-codec" };
  const audioTables = tracks.filter((t) => t.handler === "soun");
  const audioTable = audioTables.find((t) => mp4AudioEntry(t));
  const audioEntry = audioTable ? mp4AudioEntry(audioTable) : null;
  const readSlice =
    (table: Mp4TrackTable) => async (first: number, count: number) => {
      const out: Uint8Array[] = [];
      for (let i = first; i < first + count; i++) {
        const s = table.samples[i]!;
        out.push(await blobBytes(blob, s.offset, s.offset + s.size));
      }
      return out;
    };
  const analyzed = await analyzeMp4(
    {
      codec: info.codec,
      lengthSize: nalLengthSize(info.codec, v.entry.config.data),
      timescale: v.timescale,
      samples: v.samples,
      sampleData: async (i) => (await readSlice(v)(i, 1))[0]!,
      edits: v.edits,
      movieTimescale: v.movieTimescale,
    },
    audioTable && audioEntry
      ? {
          timescale: audioTable.timescale,
          samples: audioTable.samples,
          edits: audioTable.edits,
          frameTicks: audioTable.samples[0]?.duration ?? 1024,
        }
      : null,
    v.movieTimescale,
  );
  if (!analyzed.ok) return analyzed;
  return finish(
    "mp4",
    blob.size,
    analyzed.timeline,
    {
      track: 0,
      timescale: v.timescale,
      entry: {
        kind: "video",
        format: info.codec === "avc" ? "avc1" : "hev1",
        width: v.entry.width ?? 0,
        height: v.entry.height ?? 0,
        config: v.entry.config.data,
        ...(v.entry.color ? { color: v.entry.color } : {}),
      },
      mime: info.mime,
      readSlice: readSlice(v),
    },
    audioTable && audioEntry
      ? {
          track: 1,
          timescale: audioTable.timescale,
          entry: audioEntry.entry,
          mime: audioEntry.mime,
          readSlice: readSlice(audioTable),
        }
      : null,
    audioTables.length > 0 && !audioEntry ? "audio-codec" : null,
  );
}

/** MKV：直接依掃描出的檔案位移表以 `Blob.slice` 隨機讀取，不常駐任何 Cluster 記憶體。 */
function mkvBlobReader(blob: Blob, track: MkvTrackScan) {
  const prefix = track.headerPrefix;
  const prefixLen = prefix?.byteLength ?? 0;
  return async (first: number, count: number) => {
    const out: Uint8Array[] = [];
    for (let i = first; i < first + count; i++) {
      const s = track.samples[i]!;
      const raw = await blobBytes(
        blob,
        s.offset,
        s.offset + s.size - prefixLen,
      );
      if (prefix && prefixLen > 0) {
        const full = new Uint8Array(prefixLen + raw.byteLength);
        full.set(prefix, 0);
        full.set(raw, prefixLen);
        out.push(full);
      } else {
        out.push(raw);
      }
    }
    return out;
  };
}

function estimateMkvFrameTicks(track: MkvTrackScan): number {
  if (track.defaultDuration !== null && track.defaultDuration > 0)
    return track.defaultDuration;
  const head = track.samples
    .slice(0, 64)
    .map((s) => s.pts)
    .sort((a, b) => a - b);
  const diffs: number[] = [];
  for (let i = 1; i < head.length; i++) {
    const d = head[i]! - head[i - 1]!;
    if (d > 0) diffs.push(d);
  }
  if (diffs.length === 0) return Math.max(1, Math.round(track.timescale / 30));
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)]!;
}

async function mkvAudioEntry(
  track: InputAudioTrack,
): Promise<{ entry: TrackEntry; mime: string } | null> {
  const config = await track.getDecoderConfig();
  const description = config?.description
    ? new Uint8Array(config.description as ArrayBuffer)
    : null;
  const channels = track.numberOfChannels;
  const sampleRate = track.sampleRate;
  if (track.codec === "aac" && description)
    return {
      entry: {
        kind: "audio",
        format: "aac",
        channels,
        sampleRate,
        audioSpecificConfig: description,
      },
      mime: `audio/mp4; codecs="${aacCodecString(description)}"`,
    };
  if (track.codec === "opus" && description)
    return {
      entry: {
        kind: "audio",
        format: "opus",
        channels,
        sampleRate,
        opusHead: description,
      },
      mime: 'audio/mp4; codecs="opus"',
    };
  if (track.codec === "flac" && description)
    return {
      entry: {
        kind: "audio",
        format: "flac",
        channels,
        sampleRate,
        streamInfo: description,
      },
      mime: 'audio/mp4; codecs="flac"',
    };
  if (track.codec === "mp3")
    return {
      entry: { kind: "audio", format: "mp3", channels, sampleRate },
      mime: 'audio/mp4; codecs="mp4a.6B"',
    };
  return null;
}

async function openMkv(blob: Blob): Promise<SourceModelResult> {
  const input = new Input({
    source: new BlobSource(blob),
    formats: ALL_FORMATS,
  });
  let videoTrackId: number;
  let videoWidth: number;
  let videoHeight: number;
  let description: Uint8Array;
  let videoColor: VideoColorInfo | null;
  let info: { codec: VideoCodec; mime: string };
  let audio: {
    trackId: number;
    sampleRate: number;
    entry: { entry: TrackEntry; mime: string };
  } | null = null;
  let audioTrackCount: number;

  try {
    const vTrack = await input.getPrimaryVideoTrack();
    if (!vTrack) return { ok: false, reason: "no-video" };
    const vConfig = await vTrack.getDecoderConfig();
    const desc = vConfig?.description
      ? new Uint8Array(vConfig.description as ArrayBuffer)
      : null;
    if (!desc) return { ok: false, reason: "video-config" };
    const parsedInfo = videoInfo(vTrack.codec ?? "", desc);
    if (!parsedInfo) return { ok: false, reason: "video-codec" };
    videoTrackId = vTrack.id;
    videoWidth = vTrack.codedWidth;
    videoHeight = vTrack.codedHeight;
    description = desc;
    videoColor = fromVideoColorSpace(vConfig?.colorSpace);
    info = parsedInfo;

    // 多音軌時選第一條支援的（ADR D5）。
    const audioTracks = await input.getAudioTracks();
    audioTrackCount = audioTracks.length;
    for (const t of audioTracks) {
      const entry = await mkvAudioEntry(t);
      if (entry) {
        audio = { trackId: t.id, sampleRate: t.sampleRate, entry };
        break;
      }
    }
  } finally {
    input.dispose();
  }

  const audioFallbackFrameUs =
    audio && audio.sampleRate > 0
      ? Math.round((1024 * 1_000_000) / audio.sampleRate)
      : 21_333;
  const scanned = await scanMkvClusters(blob, {
    videoTrackNumber: videoTrackId,
    audioTrackNumber: audio ? audio.trackId : null,
    audioFallbackFrameUs,
  });
  if (!scanned.ok) return scanned;

  const vScan = scanned.video;
  const aScan = scanned.audio;
  const readVideo = mkvBlobReader(blob, vScan);
  const frameTicks = estimateMkvFrameTicks(vScan);
  const audioFrameTicks = aScan
    ? (aScan.defaultDuration ??
      Math.max(
        1,
        (aScan.samples[1]?.pts ??
          Math.round((audioFallbackFrameUs * aScan.timescale) / 1_000_000)) -
          (aScan.samples[0]?.pts ?? 0),
      ))
    : 0;

  const analyzed = await analyzeMkv(
    {
      codec: info.codec,
      lengthSize: nalLengthSize(info.codec, description),
      timescale: vScan.timescale,
      samples: vScan.samples.map((s) => ({
        dts: null,
        cts: s.pts,
        duration: null,
        size: s.size,
        key: s.key,
      })),
      sampleData: async (i) => (await readVideo(i, 1))[0]!,
      defaultDuration: frameTicks,
      ticksPerMs: vScan.ticksPerMs,
    },
    aScan && aScan.samples.length > 0
      ? {
          timescale: aScan.timescale,
          samples: aScan.samples.map((s) => ({
            dts: null,
            cts: s.pts,
            duration: null,
            size: s.size,
            key: true,
          })),
          frameTicks: audioFrameTicks,
        }
      : null,
  );
  if (!analyzed.ok) return analyzed;
  return finish(
    "mkv",
    blob.size,
    analyzed.timeline,
    {
      track: 0,
      timescale: vScan.timescale,
      entry: {
        kind: "video",
        format: info.codec === "avc" ? "avc1" : "hev1",
        width: videoWidth,
        height: videoHeight,
        config: description,
        ...(videoColor ? { color: videoColor } : {}),
      },
      mime: info.mime,
      readSlice: readVideo,
    },
    audio && aScan && aScan.samples.length > 0
      ? {
          track: 1,
          timescale: aScan.timescale,
          entry: audio.entry.entry,
          mime: audio.entry.mime,
          readSlice: mkvBlobReader(blob, aScan),
        }
      : null,
    audioTrackCount > 0 && !audio ? "audio-codec" : null,
    vScan,
  );
}

export async function openSource(blob: Blob): Promise<SourceModelResult> {
  try {
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    const ebml =
      head[0] === 0x1a &&
      head[1] === 0x45 &&
      head[2] === 0xdf &&
      head[3] === 0xa3;
    return ebml ? await openMkv(blob) : await openMp4(blob);
  } catch {
    return { ok: false, reason: "demux" };
  }
}
