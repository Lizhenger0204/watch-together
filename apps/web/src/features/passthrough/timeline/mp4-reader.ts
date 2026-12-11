/**
 * MP4／MOV 樣本表讀取（附錄 B §3：DTS、CTS、edit list 取自 `stts`／`ctts`／`elst`）。
 *
 * 只讀 `moov`（不讀整檔），樣本資料位置由 `stsc`／`stco`／`co64`／`stsz` 算出，
 * 之後由拆檔器以 `Blob.slice` 依位置取資料。不支援 fragmented MP4（`moof`）片源。
 */
import { parseColrBox, type VideoColorInfo } from "../fmp4/color";
import type { EditEntry, SourceSample } from "./types";

export interface Mp4SampleRef extends SourceSample {
  /** 檔案中的位元組位置。 */
  offset: number;
}

export interface Mp4SampleEntryInfo {
  /** `avc1`、`hvc1`、`hev1`、`mp4a`、`Opus`、`fLaC`…… */
  format: string;
  width?: number;
  height?: number;
  channels?: number;
  sampleRate?: number;
  /** 設定 box：`avcC`、`hvcC`、`esds`、`dOps`、`dfLa`（不含 box 標頭）。 */
  config?: { type: string; data: Uint8Array };
  /** 影像 sample entry 附帶的 `colr`（`nclx`）色彩資訊（BUG-014）。 */
  color?: VideoColorInfo;
}

export interface Mp4TrackTable {
  trackId: number;
  handler: string;
  timescale: number;
  movieTimescale: number;
  edits: EditEntry[];
  entry: Mp4SampleEntryInfo;
  samples: Mp4SampleRef[];
}

export type ReadBytes = (start: number, end: number) => Promise<Uint8Array>;

interface Box {
  type: string;
  start: number;
  /** 內容（不含標頭）在 buffer 中的範圍。 */
  body: number;
  end: number;
}

function* children(view: DataView, start: number, end: number): Generator<Box> {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7),
    );
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) size = end - offset;
    if (size < header || offset + size > end)
      throw new RangeError(`box ${type} 超出範圍`);
    yield { type, start: offset, body: offset + header, end: offset + size };
    offset += size;
  }
}

function find(view: DataView, parent: Box, ...path: string[]): Box | undefined {
  let current: Box | undefined = parent;
  for (const type of path) {
    if (!current) return undefined;
    let next: Box | undefined;
    for (const child of children(view, current.body, current.end)) {
      if (child.type === type) {
        next = child;
        break;
      }
    }
    current = next;
  }
  return current;
}

/** 掃描最上層 box 找到 `moov` 並整個讀進來。 */
export async function readMoov(
  read: ReadBytes,
  size: number,
): Promise<Uint8Array> {
  let offset = 0;
  while (offset + 8 <= size) {
    const head = await read(offset, Math.min(size, offset + 16));
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let boxSize = view.getUint32(0);
    const type = String.fromCharCode(...head.subarray(4, 8));
    if (boxSize === 1) boxSize = Number(view.getBigUint64(8));
    else if (boxSize === 0) boxSize = size - offset;
    if (boxSize < 8) throw new RangeError("box 大小錯誤");
    if (type === "moov") return read(offset, offset + boxSize);
    if (type === "moof") throw new RangeError("不支援 fragmented MP4 片源");
    offset += boxSize;
  }
  throw new RangeError("找不到 moov");
}

function readEdits(view: DataView, trak: Box): EditEntry[] {
  const elst = find(view, trak, "edts", "elst");
  if (!elst) return [];
  const version = view.getUint8(elst.body);
  const count = view.getUint32(elst.body + 4);
  const edits: EditEntry[] = [];
  let p = elst.body + 8;
  for (let i = 0; i < count; i++) {
    const segmentDuration =
      version === 1 ? Number(view.getBigUint64(p)) : view.getUint32(p);
    const mediaTime =
      version === 1 ? Number(view.getBigInt64(p + 8)) : view.getInt32(p + 4);
    p += version === 1 ? 16 : 8;
    const rateInt = view.getInt16(p);
    const rateFrac = view.getInt16(p + 2);
    p += 4;
    edits.push({
      segmentDuration,
      mediaTime,
      mediaRate: rateInt + rateFrac / 65536,
    });
  }
  return edits;
}

function readEntry(view: DataView, stsd: Box): Mp4SampleEntryInfo {
  const first = [...children(view, stsd.body + 8, stsd.end)][0];
  if (!first) throw new RangeError("stsd 沒有 sample entry");
  const info: Mp4SampleEntryInfo = { format: first.type };
  const visual = ["avc1", "avc3", "hvc1", "hev1"].includes(first.type);
  const audio = ["mp4a", "Opus", "fLaC", "ac-3", "ec-3"].includes(first.type);
  let childStart = first.end;
  if (visual) {
    info.width = view.getUint16(first.body + 24);
    info.height = view.getUint16(first.body + 26);
    childStart = first.body + 78;
  } else if (audio) {
    info.channels = view.getUint16(first.body + 16);
    info.sampleRate = view.getUint32(first.body + 24) >>> 16;
    childStart = first.body + 28;
  }
  for (const child of children(view, childStart, first.end)) {
    if (
      !info.config &&
      ["avcC", "hvcC", "esds", "dOps", "dfLa"].includes(child.type)
    ) {
      const bytes = new Uint8Array(
        view.buffer,
        view.byteOffset + child.body,
        child.end - child.body,
      );
      info.config = { type: child.type, data: bytes.slice() };
      if (!visual) break;
    } else if (visual && !info.color && child.type === "colr") {
      const bytes = new Uint8Array(
        view.buffer,
        view.byteOffset + child.body,
        child.end - child.body,
      );
      const parsed = parseColrBox(bytes);
      if (parsed) info.color = parsed;
    }
  }
  return info;
}

function readSamples(view: DataView, stbl: Box): Mp4SampleRef[] {
  const need = (type: string) => {
    const b = find(view, stbl, type);
    if (!b) throw new RangeError(`缺少 ${type}`);
    return b;
  };
  // stsz／stz2
  const sizes: number[] = [];
  const stsz = find(view, stbl, "stsz");
  if (stsz) {
    const fixed = view.getUint32(stsz.body + 4);
    const count = view.getUint32(stsz.body + 8);
    for (let i = 0; i < count; i++)
      sizes.push(fixed || view.getUint32(stsz.body + 12 + i * 4));
  } else {
    const stz2 = need("stz2");
    const field = view.getUint8(stz2.body + 7);
    if (field !== 4 && field !== 8 && field !== 16)
      throw new RangeError("stz2 欄寬不合法");
    const count = view.getUint32(stz2.body + 8);
    for (let i = 0; i < count; i++) {
      const p = stz2.body + 12;
      sizes.push(
        field === 16
          ? view.getUint16(p + i * 2)
          : field === 8
            ? view.getUint8(p + i)
            : (view.getUint8(p + (i >> 1)) >> (i & 1 ? 0 : 4)) & 0xf,
      );
    }
  }
  const n = sizes.length;
  // stts → DTS、duration
  const stts = need("stts");
  const durations: number[] = [];
  for (let i = 0, count = view.getUint32(stts.body + 4); i < count; i++) {
    const c = view.getUint32(stts.body + 8 + i * 8);
    const d = view.getUint32(stts.body + 12 + i * 8);
    for (let k = 0; k < c; k++) durations.push(d);
  }
  if (durations.length !== n) throw new RangeError("stts 與 stsz 數量不符");
  // ctts：version 0 是無號數，version 1 是有號數（ISO/IEC 14496-12）。
  const offsets = new Array<number>(n).fill(0);
  const ctts = find(view, stbl, "ctts");
  if (ctts) {
    const signed = view.getUint8(ctts.body) === 1;
    let k = 0;
    for (let i = 0, count = view.getUint32(ctts.body + 4); i < count; i++) {
      const c = view.getUint32(ctts.body + 8 + i * 8);
      const o = signed
        ? view.getInt32(ctts.body + 12 + i * 8)
        : view.getUint32(ctts.body + 12 + i * 8);
      for (let j = 0; j < c && k < n; j++) offsets[k++] = o;
    }
  }
  // stss（沒有 = 全部都是同步樣本）
  const stss = find(view, stbl, "stss");
  let keys: Set<number> | null = null;
  if (stss) {
    keys = new Set();
    for (let i = 0, count = view.getUint32(stss.body + 4); i < count; i++)
      keys.add(view.getUint32(stss.body + 8 + i * 4) - 1);
  }
  // stco／co64 ＋ stsc → 位置
  const co64 = find(view, stbl, "co64");
  const stco = co64 ?? need("stco");
  const chunkOffsets: number[] = [];
  for (let i = 0, count = view.getUint32(stco.body + 4); i < count; i++) {
    if (co64) {
      const big = view.getBigUint64(stco.body + 8 + i * 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER))
        throw new RangeError("co64 超出範圍");
      chunkOffsets.push(Number(big));
    } else chunkOffsets.push(view.getUint32(stco.body + 8 + i * 4));
  }
  const stsc = need("stsc");
  const runs: { firstChunk: number; perChunk: number }[] = [];
  for (let i = 0, count = view.getUint32(stsc.body + 4); i < count; i++) {
    // 只支援單一 sample entry；中途切換 sample description 的片源不支援。
    if (view.getUint32(stsc.body + 16 + i * 12) !== 1)
      throw new RangeError("不支援多個 sample entry");
    runs.push({
      firstChunk: view.getUint32(stsc.body + 8 + i * 12) - 1,
      perChunk: view.getUint32(stsc.body + 12 + i * 12),
    });
  }
  const fileOffsets: number[] = [];
  let sample = 0;
  for (let r = 0; r < runs.length && sample < n; r++) {
    const last =
      r + 1 < runs.length ? runs[r + 1]!.firstChunk : chunkOffsets.length;
    for (let chunk = runs[r]!.firstChunk; chunk < last && sample < n; chunk++) {
      let pos = chunkOffsets[chunk]!;
      for (let k = 0; k < runs[r]!.perChunk && sample < n; k++) {
        fileOffsets.push(pos);
        pos += sizes[sample++]!;
      }
    }
  }
  if (fileOffsets.length !== n) throw new RangeError("stsc／stco 與樣本數不符");
  const out: Mp4SampleRef[] = [];
  let dts = 0;
  for (let i = 0; i < n; i++) {
    out.push({
      dts,
      cts: dts + offsets[i]!,
      duration: durations[i]!,
      size: sizes[i]!,
      key: keys ? keys.has(i) : true,
      offset: fileOffsets[i]!,
    });
    dts += durations[i]!;
  }
  return out;
}

export function parseMoov(moov: Uint8Array): Mp4TrackTable[] {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const root = [...children(view, 0, moov.byteLength)][0];
  if (!root || root.type !== "moov") throw new RangeError("不是 moov");
  const mvhd = find(view, root, "mvhd");
  if (!mvhd) throw new RangeError("缺少 mvhd");
  const movieTimescale = view.getUint32(
    mvhd.body + (view.getUint8(mvhd.body) === 1 ? 20 : 12),
  );
  const tracks: Mp4TrackTable[] = [];
  for (const trak of children(view, root.body, root.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = find(view, trak, "tkhd");
    const mdhd = find(view, trak, "mdia", "mdhd");
    const hdlr = find(view, trak, "mdia", "hdlr");
    const stbl = find(view, trak, "mdia", "minf", "stbl");
    const stsd = stbl && find(view, stbl, "stsd");
    if (!tkhd || !mdhd || !hdlr || !stbl || !stsd) continue;
    const handler = String.fromCharCode(
      ...moov.subarray(hdlr.body + 8, hdlr.body + 12),
    );
    // 只解析影像與音訊軌：略過字幕（sbtl／text／subt）、章節、timecode（tmcd）與 metadata 軌，
    // 避免非影音軌的多 sample entry 或特殊 stsd／stts 打斷整支 MP4 的拆檔。
    if (handler !== "vide" && handler !== "soun") continue;
    const tkVersion = view.getUint8(tkhd.body);
    const mdVersion = view.getUint8(mdhd.body);
    let entry: Mp4SampleEntryInfo;
    let samples: Mp4SampleRef[];
    try {
      entry = readEntry(view, stsd);
      samples = readSamples(view, stbl);
    } catch (error) {
      // 單條不支援的音軌（如 QuickTime v1/v2 特殊格式）標為不可用，不打斷影片或其他合法音軌，
      // 同時保留 soun 軌計數讓房主看到「音軌格式不支援」提示。
      if (handler === "soun") {
        entry = { format: "unknown" };
        samples = [];
      } else {
        throw error;
      }
    }
    tracks.push({
      trackId: view.getUint32(tkhd.body + (tkVersion === 1 ? 20 : 12)),
      handler,
      timescale: view.getUint32(mdhd.body + (mdVersion === 1 ? 20 : 12)),
      movieTimescale,
      edits: readEdits(view, trak),
      entry,
      samples,
    });
  }
  return tracks;
}

/** esds 裡的 objectTypeIndication 與 DecoderSpecificInfo（AAC 的 AudioSpecificConfig）。 */
export function parseEsds(esds: Uint8Array): {
  objectType: number;
  decoderSpecificInfo: Uint8Array | null;
} {
  let p = 4; // version + flags
  const readDescriptor = () => {
    const tag = esds[p++]!;
    let length = 0;
    for (let i = 0; i < 4; i++) {
      const b = esds[p++]!;
      length = (length << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return { tag, length, body: p };
  };
  const es = readDescriptor();
  if (es.tag !== 0x03) throw new RangeError("esds 缺少 ES_Descriptor");
  const flags = esds[p + 2]!;
  p += 3;
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + esds[p]!;
  if (flags & 0x20) p += 2;
  const dc = readDescriptor();
  if (dc.tag !== 0x04)
    throw new RangeError("esds 缺少 DecoderConfigDescriptor");
  const objectType = esds[p]!;
  p += 13;
  if (p < dc.body + dc.length) {
    const dsi = readDescriptor();
    if (dsi.tag === 0x05)
      return { objectType, decoderSpecificInfo: esds.slice(p, p + dsi.length) };
  }
  return { objectType, decoderSpecificInfo: null };
}
