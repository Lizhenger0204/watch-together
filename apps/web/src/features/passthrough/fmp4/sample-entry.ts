/**
 * Sample entry 與設定 box（附錄 B §5）。
 */
import { box, ByteWriter, fullBox, type Bytes } from "./boxes";
import { encodeColrBox, type VideoColorInfo } from "./color";

export type VideoEntry = {
  kind: "video";
  /** `avc1`、`hev1` 或 `hvc1`。 */
  format: "avc1" | "hev1" | "hvc1";
  width: number;
  height: number;
  /** `avcC`／`hvcC` 的內容（不含 box 標頭），即 WebCodecs `decoderConfig.description`。 */
  config: Uint8Array;
  /** 選填色彩資訊；有明確欄位時寫入 `colr`（`nclx`）box（BUG-014）。 */
  color?: VideoColorInfo;
};

export type AudioEntry =
  | {
      kind: "audio";
      format: "aac";
      channels: number;
      sampleRate: number;
      audioSpecificConfig: Uint8Array;
    }
  | { kind: "audio"; format: "mp3"; channels: number; sampleRate: number }
  | {
      kind: "audio";
      format: "opus";
      channels: number;
      sampleRate: number;
      /** WebM／Ogg 的 OpusHead（MKV），或 MP4 已有的 dOps 內容（二擇一）。 */
      opusHead?: Uint8Array;
      dops?: Uint8Array;
    }
  | {
      kind: "audio";
      format: "flac";
      channels: number;
      sampleRate: number;
      /** "fLaC"＋metadata blocks（MKV），或 MP4 已有的 dfLa 內容（含 version／flags，二擇一）。 */
      streamInfo?: Uint8Array;
      dfla?: Uint8Array;
    };

export type TrackEntry = VideoEntry | AudioEntry;

function visualSampleEntry(entry: VideoEntry): Bytes {
  const configType = entry.format === "avc1" ? "avcC" : "hvcC";
  const body = new ByteWriter()
    .zeros(6)
    .u16(1) // data_reference_index
    .zeros(16) // pre_defined + reserved
    .u16(entry.width)
    .u16(entry.height)
    .u32(0x00480000) // 72 dpi
    .u32(0x00480000)
    .u32(0)
    .u16(1) // frame_count
    .zeros(32) // compressorname
    .u16(0x0018)
    .u16(0xffff)
    .bytes();
  const colr = encodeColrBox(entry.color);
  return colr
    ? box(entry.format, body, box(configType, entry.config), colr)
    : box(entry.format, body, box(configType, entry.config));
}

function audioSampleEntryHeader(channels: number, sampleRate: number) {
  return new ByteWriter()
    .zeros(6)
    .u16(1)
    .zeros(8)
    .u16(channels)
    .u16(16)
    .u16(0)
    .u16(0)
    .u32((Math.min(sampleRate, 0xffff) << 16) >>> 0)
    .bytes();
}

/** MPEG-4 descriptor：長度以最少位元組的 7-bit 編碼。 */
function descriptor(tag: number, payload: Uint8Array): Bytes {
  const lengthBytes: number[] = [];
  let length = payload.byteLength;
  do {
    lengthBytes.unshift(length & 0x7f);
    length >>= 7;
  } while (length > 0);
  for (let i = 0; i < lengthBytes.length - 1; i++) lengthBytes[i]! |= 0x80;
  return new ByteWriter()
    .u8(tag)
    .raw(Uint8Array.from(lengthBytes))
    .raw(payload)
    .bytes();
}

function esds(
  objectType: number,
  decoderSpecificInfo: Uint8Array | null,
): Bytes {
  const decoderConfig = new ByteWriter()
    .u8(objectType)
    .u8(0x15) // streamType audio(5) << 2 | reserved 1
    .u24(0)
    .u32(0)
    .u32(0);
  if (decoderSpecificInfo)
    decoderConfig.raw(descriptor(0x05, decoderSpecificInfo));
  const es = new ByteWriter()
    .u16(0) // ES_ID
    .u8(0) // flags
    .raw(descriptor(0x04, decoderConfig.bytes()))
    .raw(descriptor(0x06, Uint8Array.of(0x02)));
  return fullBox("esds", 0, 0, descriptor(0x03, es.bytes()));
}

/** WebM／Ogg 的 OpusHead（little-endian，含 "OpusHead" 魔數）轉成 ISO 的 dOps（big-endian）。 */
export function opusHeadToDops(head: Uint8Array): Bytes {
  if (
    head.byteLength < 19 ||
    String.fromCharCode(...head.subarray(0, 8)) !== "OpusHead"
  )
    throw new RangeError("OpusHead 格式錯誤");
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const channels = head[9]!;
  const family = head[18]!;
  const w = new ByteWriter()
    .u8(0) // version
    .u8(channels)
    .u16(view.getUint16(10, true)) // PreSkip
    .u32(view.getUint32(12, true)) // InputSampleRate
    .u16(view.getInt16(16, true) & 0xffff) // OutputGain
    .u8(family);
  if (family !== 0) {
    if (head.byteLength < 21 + channels)
      throw new RangeError("OpusHead 缺少聲道對應表");
    w.raw(head.subarray(19, 21 + channels));
  }
  return box("dOps", w.bytes());
}

/** FLAC CodecPrivate（"fLaC" ＋ metadata blocks）或單獨的 STREAMINFO block 轉成 dfLa。 */
export function flacToDfla(data: Uint8Array): Bytes {
  const blocks =
    String.fromCharCode(...data.subarray(0, 4)) === "fLaC"
      ? data.subarray(4)
      : data;
  if (blocks.byteLength < 4 + 34 || (blocks[0]! & 0x7f) !== 0)
    throw new RangeError("FLAC 缺少 STREAMINFO");
  // 只保留 STREAMINFO，並標成最後一個 block（ISO/IEC 14496-12 FLAC 對應規範允許）。
  const streamInfo = blocks.slice(0, 4 + 34);
  streamInfo[0] = 0x80;
  return fullBox("dfLa", 0, 0, streamInfo);
}

function audioSampleEntry(entry: AudioEntry): Bytes {
  switch (entry.format) {
    case "aac":
      return box(
        "mp4a",
        audioSampleEntryHeader(entry.channels, entry.sampleRate),
        esds(0x40, entry.audioSpecificConfig),
      );
    case "mp3":
      return box(
        "mp4a",
        audioSampleEntryHeader(entry.channels, entry.sampleRate),
        esds(0x6b, null),
      );
    case "opus":
      return box(
        "Opus",
        audioSampleEntryHeader(entry.channels, 48000),
        entry.dops
          ? box("dOps", entry.dops)
          : opusHeadToDops(entry.opusHead ?? new Uint8Array()),
      );
    case "flac":
      return box(
        "fLaC",
        audioSampleEntryHeader(entry.channels, entry.sampleRate),
        entry.dfla
          ? box("dfLa", entry.dfla)
          : flacToDfla(entry.streamInfo ?? new Uint8Array()),
      );
  }
}

export function sampleEntry(entry: TrackEntry): Bytes {
  return entry.kind === "video"
    ? visualSampleEntry(entry)
    : audioSampleEntry(entry);
}
