/**
 * 房主端拆檔：把片源 Blob 變成原片直送需要的模型（時間軸、片段表、每軌的 init 與樣本讀取）。
 *
 * - MP4／MOV：自己讀 `moov` 樣本表（附錄 B §3 需要 DTS 與 edit list），樣本資料以 `Blob.slice` 讀。
 * - MKV／WebM：用 mediabunny 取區塊時間與資料，DTS 依附錄 B §3 推導；時間以毫秒為 tick。
 * 驗證不過就回原因，該片源停用第一、二層（第三層照常）。
 */
import {
  ALL_FORMATS,
  BlobSource,
  EncodedPacketSink,
  Input,
  type EncodedPacket,
  type InputAudioTrack,
  type InputVideoTrack,
} from "mediabunny";
import {
  aacCodecString,
  avcCodecString,
  hevcCodecString,
} from "../fmp4/codec-string";
import type { TrackEntry } from "../fmp4/sample-entry";
import { planSegments, type SegmentPlan } from "../segment/segtable";
import {
  analyzeMkv,
  analyzeMp4,
  nalLengthSize,
  type Timeline,
} from "../timeline/analyze";
import type { VideoCodec } from "../timeline/entries";
import {
  parseEsds,
  parseMoov,
  readMoov,
  type Mp4TrackTable,
} from "../timeline/mp4-reader";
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
    lastFrameSeconds: number;
  };
  audio: SourceTrack | null;
  /** 有音軌但不支援（AC-3、DTS……）時的說明；只送影像。 */
  audioNotice: string | null;
  timeline: Timeline;
  plan: SegmentPlan;
  /** 片源平均位元率（bit/s，含音軌）。 */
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
    "samples" | "entries" | "frameSeconds" | "lastFrameSeconds"
  >,
  audio: Omit<SourceTrack, "samples"> | null,
  audioNotice: string | null,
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
  // 以實際選用的影音軌封裝大小計算平均位元率，不被 MKV 未選用的多音軌或字幕灌水。
  let selectedBytes = 0;
  for (const slice of plan.plan.video) selectedBytes += slice.bytes;
  for (const slice of plan.plan.audio ?? []) selectedBytes += slice.bytes;
  return {
    ok: true,
    model: {
      container,
      video: {
        ...video,
        samples: timeline.video.samples,
        entries: timeline.video.entries,
        frameSeconds,
        lastFrameSeconds,
      },
      audio:
        audio && timeline.audio
          ? { ...audio, samples: timeline.audio.samples }
          : null,
      audioNotice,
      timeline,
      plan: plan.plan,
      bitrate: Math.round(
        ((selectedBytes > 0 ? selectedBytes : size) * 8) / seconds,
      ),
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

const MKV_CHECKPOINT_STRIDE = 32;

/** MKV：依解碼順序讀取樣本（稀疏 metadataOnly checkpoint＋getNextPacket，避開 B 幀下依 PTS 查錯封包）。 */
function mkvReader(
  sink: EncodedPacketSink,
  checkpoints: ReadonlyMap<number, EncodedPacket>,
) {
  return async (first: number, count: number) => {
    if (count <= 0) return [];
    let packet: EncodedPacket | null;
    if (first === 0) {
      packet = await sink.getFirstPacket();
    } else {
      const cpIdx =
        Math.floor(first / MKV_CHECKPOINT_STRIDE) * MKV_CHECKPOINT_STRIDE - 1;
      let cursor: EncodedPacket | null =
        cpIdx >= 0
          ? (checkpoints.get(cpIdx) ?? null)
          : await sink.getFirstPacket({ metadataOnly: true });
      let curIdx = cpIdx >= 0 ? cpIdx : 0;
      while (cursor && curIdx < first - 1) {
        cursor = await sink.getNextPacket(cursor, { metadataOnly: true });
        curIdx++;
      }
      packet = cursor ? await sink.getNextPacket(cursor) : null;
    }
    const out: Uint8Array[] = [];
    for (let i = 0; i < count && packet; i++) {
      out.push(packet.data);
      if (i + 1 < count) packet = await sink.getNextPacket(packet);
    }
    if (out.length !== count) throw new Error("讀不到 MKV 樣本");
    return out;
  };
}

/** 分析入口用：按遞增順序推進游標，非目標格只讀 metadata，避免重複尋軌。 */
function mkvSequentialReader(sink: EncodedPacketSink) {
  let cursor: EncodedPacket | null = null;
  let cursorIndex = -1;
  return async (index: number) => {
    if (index === 0) {
      cursor = await sink.getFirstPacket();
      cursorIndex = 0;
      if (!cursor) throw new Error("讀不到 MKV 樣本");
      return cursor.data;
    }
    if (!cursor || index <= cursorIndex) {
      cursor = await sink.getFirstPacket({ metadataOnly: true });
      cursorIndex = 0;
    }
    while (cursor && cursorIndex < index - 1) {
      cursor = await sink.getNextPacket(cursor, { metadataOnly: true });
      cursorIndex++;
    }
    cursor = cursor ? await sink.getNextPacket(cursor) : null;
    cursorIndex = index;
    if (!cursor) throw new Error("讀不到 MKV 樣本");
    return cursor.data;
  };
}

async function mkvPackets(track: InputVideoTrack | InputAudioTrack) {
  const sink = new EncodedPacketSink(track);
  const checkpoints = new Map<number, EncodedPacket>();
  const samples: {
    dts: null;
    cts: number;
    duration: null;
    size: number;
    key: boolean;
  }[] = [];
  let index = 0;
  for await (const p of sink.packets(undefined, undefined, {
    metadataOnly: true,
  })) {
    const ms = p.timestamp * 1000;
    if (Math.abs(ms - Math.round(ms)) > 1e-3) return null;
    if (index % MKV_CHECKPOINT_STRIDE === MKV_CHECKPOINT_STRIDE - 1)
      checkpoints.set(index, p);
    samples.push({
      dts: null,
      cts: Math.round(ms),
      duration: null,
      size: p.byteLength,
      key: p.type === "key",
    });
    index++;
  }
  return { sink, checkpoints, samples };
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
  const vTrack = await input.getPrimaryVideoTrack();
  if (!vTrack) return { ok: false, reason: "no-video" };
  const vConfig = await vTrack.getDecoderConfig();
  const description = vConfig?.description
    ? new Uint8Array(vConfig.description as ArrayBuffer)
    : null;
  if (!description) return { ok: false, reason: "video-config" };
  const info = videoInfo(vTrack.codec ?? "", description);
  if (!info) return { ok: false, reason: "video-codec" };
  const video = await mkvPackets(vTrack);
  if (!video) return { ok: false, reason: "mkv-timescale" };
  // 多音軌時選第一條支援的（ADR D5）。
  let audio: {
    track: InputAudioTrack;
    entry: { entry: TrackEntry; mime: string };
  } | null = null;
  const audioTracks = await input.getAudioTracks();
  for (const t of audioTracks) {
    const entry = await mkvAudioEntry(t);
    if (entry) {
      audio = { track: t, entry };
      break;
    }
  }
  const audioPackets = audio ? await mkvPackets(audio.track) : null;
  if (audio && !audioPackets) return { ok: false, reason: "mkv-timescale" };
  const frameMs = Math.max(
    1,
    Math.round(
      1000 / ((await vTrack.computePacketStats(50)).averagePacketRate || 30),
    ),
  );
  const readVideo = mkvReader(video.sink, video.checkpoints);
  const analyzed = await analyzeMkv(
    {
      codec: info.codec,
      lengthSize: nalLengthSize(info.codec, description),
      timescale: 1000,
      samples: video.samples,
      sampleData: mkvSequentialReader(video.sink),
      defaultDuration: frameMs,
      ticksPerMs: 1,
    },
    audioPackets
      ? {
          timescale: 1000,
          samples: audioPackets.samples,
          frameTicks: Math.max(
            1,
            (audioPackets.samples[1]?.cts ?? 21) -
              (audioPackets.samples[0]?.cts ?? 0),
          ),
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
      timescale: 1000,
      entry: {
        kind: "video",
        format: info.codec === "avc" ? "avc1" : "hev1",
        width: vTrack.codedWidth,
        height: vTrack.codedHeight,
        config: description,
      },
      mime: info.mime,
      readSlice: readVideo,
    },
    audio && audioPackets
      ? {
          track: 1,
          timescale: 1000,
          entry: audio.entry.entry,
          mime: audio.entry.mime,
          readSlice: mkvReader(audioPackets.sink, audioPackets.checkpoints),
        }
      : null,
    audioTracks.length > 0 && !audio ? "audio-codec" : null,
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
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error
          ? `demux: ${error.message}`.slice(0, 64)
          : "demux",
    };
  }
}
