/**
 * Init segment（每軌一份，影像與音訊各自的 SourceBuffer，附錄 F §3）。
 */
import { box, ByteWriter, concat, fullBox, type Bytes } from "./boxes";
import { sampleEntry, type TrackEntry } from "./sample-entry";

export const TRACK_ID = 1;

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

function matrix(w: ByteWriter) {
  for (const value of MATRIX) w.u32(value);
  return w;
}

function mvhd(timescale: number) {
  const w = new ByteWriter()
    .u32(0)
    .u32(0)
    .u32(timescale)
    .u32(0)
    .u32(0x00010000)
    .u16(0x0100)
    .zeros(10);
  matrix(w)
    .zeros(24)
    .u32(TRACK_ID + 1);
  return fullBox("mvhd", 0, 0, w.bytes());
}

function tkhd(entry: TrackEntry) {
  const w = new ByteWriter()
    .u32(0)
    .u32(0)
    .u32(TRACK_ID)
    .u32(0)
    .u32(0) // duration
    .zeros(8)
    .u16(0) // layer
    .u16(0) // alternate_group
    .u16(entry.kind === "audio" ? 0x0100 : 0)
    .u16(0);
  matrix(w);
  if (entry.kind === "video")
    w.u32((entry.width << 16) >>> 0).u32((entry.height << 16) >>> 0);
  else w.u32(0).u32(0);
  return fullBox("tkhd", 0, 3, w.bytes());
}

function mdhd(timescale: number) {
  // language 'und' = 0x55c4
  return fullBox(
    "mdhd",
    0,
    0,
    new ByteWriter()
      .u32(0)
      .u32(0)
      .u32(timescale)
      .u32(0)
      .u16(0x55c4)
      .u16(0)
      .bytes(),
  );
}

function hdlr(entry: TrackEntry) {
  const video = entry.kind === "video";
  return fullBox(
    "hdlr",
    0,
    0,
    new ByteWriter()
      .u32(0)
      .ascii(video ? "vide" : "soun")
      .zeros(12)
      .ascii(video ? "VideoHandler" : "SoundHandler")
      .u8(0)
      .bytes(),
  );
}

function minf(entry: TrackEntry) {
  const header =
    entry.kind === "video"
      ? fullBox("vmhd", 0, 1, new ByteWriter().zeros(8).bytes())
      : fullBox("smhd", 0, 0, new ByteWriter().zeros(4).bytes());
  const dinf = box(
    "dinf",
    fullBox(
      "dref",
      0,
      0,
      new ByteWriter().u32(1).bytes(),
      fullBox("url ", 0, 1),
    ),
  );
  const stbl = box(
    "stbl",
    fullBox("stsd", 0, 0, new ByteWriter().u32(1).bytes(), sampleEntry(entry)),
    fullBox("stts", 0, 0, new ByteWriter().u32(0).bytes()),
    fullBox("stsc", 0, 0, new ByteWriter().u32(0).bytes()),
    fullBox("stsz", 0, 0, new ByteWriter().u32(0).u32(0).bytes()),
    fullBox("stco", 0, 0, new ByteWriter().u32(0).bytes()),
  );
  return box("minf", header, dinf, stbl);
}

export function initSegment(entry: TrackEntry, timescale: number): Bytes {
  const ftyp = box(
    "ftyp",
    new ByteWriter().ascii("iso6").u32(0).ascii("iso6").ascii("mp41").bytes(),
  );
  const trak = box(
    "trak",
    tkhd(entry),
    box("mdia", mdhd(timescale), hdlr(entry), minf(entry)),
  );
  const mvex = box(
    "mvex",
    fullBox(
      "trex",
      0,
      0,
      new ByteWriter().u32(TRACK_ID).u32(1).u32(0).u32(0).u32(0).bytes(),
    ),
  );
  return concat(ftyp, box("moov", mvhd(timescale), trak, mvex));
}
