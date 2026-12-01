/**
 * Matroska（MKV／WebM）低階 EBML 解析、滑動視窗讀取器與 Lacing 展開（docs/specs/passthrough.md §3）。
 */

const BUFFER_SIZE = 4 * 1024 * 1024;

export const ID_EBML = 0x1a45dfa3;
export const ID_SEGMENT = 0x18538067;
export const ID_SEEK_HEAD = 0x114d9b74;
export const ID_SEEK = 0x4dbb;
export const ID_SEEK_ID = 0x53ab;
export const ID_SEEK_POS = 0x53ac;
export const ID_INFO = 0x1549a966;
export const ID_TIMESTAMP_SCALE = 0x2ad7b1;
export const ID_TRACKS = 0x1654ae6b;
export const ID_TRACK_ENTRY = 0xae;
export const ID_TRACK_NUMBER = 0xd7;
export const ID_DEFAULT_DURATION = 0x23e383;
export const ID_CODEC_DELAY = 0x56aa;
export const ID_CONTENT_ENCODINGS = 0x6d80;
export const ID_CONTENT_ENCODING = 0x6240;
export const ID_CONTENT_ENCODING_TYPE = 0x5033;
export const ID_CONTENT_COMPRESSION = 0x5034;
export const ID_CONTENT_COMP_ALGO = 0x4254;
export const ID_CONTENT_COMP_SETTINGS = 0x4255;
export const ID_CLUSTER = 0x1f43b675;
export const ID_CLUSTER_TIMESTAMP = 0xe7;
export const ID_SIMPLE_BLOCK = 0xa3;
export const ID_BLOCK_GROUP = 0xa0;
export const ID_BLOCK = 0xa1;
export const ID_BLOCK_DURATION = 0x9b;
export const ID_REFERENCE_BLOCK = 0xfb;

export const SEGMENT_LEVEL_IDS = new Set([
  ID_EBML,
  ID_SEGMENT,
  ID_SEEK_HEAD,
  ID_INFO,
  ID_TRACKS,
  0x1043a770, // Chapters
  ID_CLUSTER,
  0x1c53bb6b, // Cues
  0x1941a469, // Attachments
  0x1254c367, // Tags
]);

export interface MkvTrackMeta {
  defaultDurationNs: number | null;
  codecDelayNs: number;
  headerPrefix: Uint8Array | null;
  unsupportedEncoding: string | null;
}

export interface RawFrame {
  offset: number;
  size: number;
}

export function readEbmlId(
  buf: Uint8Array,
  pos: number,
): { id: number; length: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length <= 4) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || pos + length > buf.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + buf[pos + i]!;
  return { id, length };
}

export function readEbmlVint(
  buf: Uint8Array,
  pos: number,
): { value: number; length: number; unknown: boolean } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length <= 8) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || pos + length > buf.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i++) {
    const byte = buf[pos + i]!;
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  if (!allOnes && value > Number.MAX_SAFE_INTEGER) return null;
  return { value, length, unknown: allOnes };
}

export function readUintBE(
  buf: Uint8Array,
  start: number,
  end: number,
): number {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + buf[i]!;
  return value;
}

function iterateChildren(buf: Uint8Array, start: number, end: number) {
  const out: { id: number; dataStart: number; dataEnd: number }[] = [];
  let pos = start;
  while (pos < end) {
    const id = readEbmlId(buf, pos);
    if (!id) break;
    pos += id.length;
    const size = readEbmlVint(buf, pos);
    if (!size) break;
    pos += size.length;
    const dataEnd = size.unknown ? end : Math.min(end, pos + size.value);
    out.push({ id: id.id, dataStart: pos, dataEnd });
    if (size.unknown) break;
    pos = dataEnd;
  }
  return out;
}

/** 固定 4 MiB 滑動視窗讀取器：合併相鄰 block 的讀取次數並避免長片將整檔常駐記憶體。 */
export class BlobScanner {
  private buf = new Uint8Array(0);
  private bufStart = 0;
  pos = 0;

  constructor(private readonly blob: Blob) {}

  skipTo(target: number) {
    this.pos = Math.min(this.blob.size, Math.max(0, target));
  }

  private async fill(minBytes: number): Promise<boolean> {
    if (this.pos >= this.blob.size) return false;
    const avail = this.bufStart + this.buf.length - this.pos;
    if (this.pos >= this.bufStart && avail >= minBytes) return true;
    const len = Math.min(
      this.blob.size - this.pos,
      Math.max(BUFFER_SIZE, minBytes),
    );
    this.bufStart = this.pos;
    this.buf = new Uint8Array(
      await this.blob.slice(this.pos, this.pos + len).arrayBuffer(),
    );
    return this.buf.length > 0;
  }

  async peekHeader(): Promise<{
    id: number;
    dataStart: number;
    size: number;
    unknown: boolean;
  } | null> {
    if (!(await this.fill(16))) return null;
    const rel = this.pos - this.bufStart;
    const id = readEbmlId(this.buf, rel);
    if (!id) return null;
    const size = readEbmlVint(this.buf, rel + id.length);
    if (!size) return null;
    return {
      id: id.id,
      dataStart: this.pos + id.length + size.length,
      size: size.value,
      unknown: size.unknown,
    };
  }

  async readSlice(start: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    if (
      start >= this.bufStart &&
      start + length <= this.bufStart + this.buf.length
    ) {
      const rel = start - this.bufStart;
      return this.buf.subarray(rel, rel + length);
    }
    if (length <= BUFFER_SIZE) {
      this.pos = start;
      await this.fill(length);
      const rel = start - this.bufStart;
      return this.buf.subarray(rel, Math.min(this.buf.length, rel + length));
    }
    return new Uint8Array(
      await this.blob.slice(start, start + length).arrayBuffer(),
    );
  }
}

export function parseInfo(buf: Uint8Array): number {
  let timestampScale = 1_000_000;
  for (const child of iterateChildren(buf, 0, buf.length)) {
    if (child.id === ID_TIMESTAMP_SCALE) {
      const value = readUintBE(buf, child.dataStart, child.dataEnd);
      if (value > 0) timestampScale = value;
    }
  }
  return timestampScale;
}

function parseTrackEncoding(buf: Uint8Array, start: number, end: number) {
  let headerPrefix: Uint8Array | null = null;
  for (const enc of iterateChildren(buf, start, end)) {
    if (enc.id !== ID_CONTENT_ENCODING) continue;
    let type = 0;
    let algo = 0;
    let settings: Uint8Array | null = null;
    for (const field of iterateChildren(buf, enc.dataStart, enc.dataEnd)) {
      if (field.id === ID_CONTENT_ENCODING_TYPE) {
        type = readUintBE(buf, field.dataStart, field.dataEnd);
      } else if (field.id === ID_CONTENT_COMPRESSION) {
        for (const c of iterateChildren(buf, field.dataStart, field.dataEnd)) {
          if (c.id === ID_CONTENT_COMP_ALGO) {
            algo = readUintBE(buf, c.dataStart, c.dataEnd);
          } else if (c.id === ID_CONTENT_COMP_SETTINGS) {
            settings = buf.slice(c.dataStart, c.dataEnd);
          }
        }
      }
    }
    if (type === 1) return { headerPrefix: null, unsupported: "mkv-encrypted" };
    if (type !== 0 || algo !== 3)
      return { headerPrefix: null, unsupported: "mkv-content-encoding" };
    if (settings && settings.length > 0) {
      if (headerPrefix) {
        const merged: Uint8Array = new Uint8Array(
          headerPrefix.length + settings.length,
        );
        merged.set(headerPrefix, 0);
        merged.set(settings, headerPrefix.length);
        headerPrefix = merged;
      } else {
        headerPrefix = settings;
      }
    }
  }
  return { headerPrefix, unsupported: null };
}

export function parseTracksMeta(buf: Uint8Array, wanted: ReadonlySet<number>) {
  const map = new Map<number, MkvTrackMeta>();
  for (const entry of iterateChildren(buf, 0, buf.length)) {
    if (entry.id !== ID_TRACK_ENTRY) continue;
    let trackNumber = -1;
    let defaultDurationNs: number | null = null;
    let codecDelayNs = 0;
    let headerPrefix: Uint8Array | null = null;
    let unsupportedEncoding: string | null = null;
    for (const field of iterateChildren(buf, entry.dataStart, entry.dataEnd)) {
      if (field.id === ID_TRACK_NUMBER) {
        trackNumber = readUintBE(buf, field.dataStart, field.dataEnd);
      } else if (field.id === ID_DEFAULT_DURATION) {
        const v = readUintBE(buf, field.dataStart, field.dataEnd);
        if (v > 0) defaultDurationNs = v;
      } else if (field.id === ID_CODEC_DELAY) {
        codecDelayNs = readUintBE(buf, field.dataStart, field.dataEnd);
      } else if (field.id === ID_CONTENT_ENCODINGS) {
        const enc = parseTrackEncoding(buf, field.dataStart, field.dataEnd);
        headerPrefix = enc.headerPrefix;
        unsupportedEncoding = enc.unsupported;
      }
    }
    if (wanted.has(trackNumber)) {
      map.set(trackNumber, {
        defaultDurationNs,
        codecDelayNs,
        headerPrefix,
        unsupportedEncoding,
      });
    }
  }
  return map;
}

export function parseSeekHead(buf: Uint8Array, segmentDataStart: number) {
  let infoOffset: number | null = null;
  let tracksOffset: number | null = null;
  for (const child of iterateChildren(buf, 0, buf.length)) {
    if (child.id !== ID_SEEK) continue;
    let seekId = 0;
    let seekPos: number | null = null;
    for (const field of iterateChildren(buf, child.dataStart, child.dataEnd)) {
      if (field.id === ID_SEEK_ID) {
        seekId = readUintBE(buf, field.dataStart, field.dataEnd);
      } else if (field.id === ID_SEEK_POS) {
        seekPos = readUintBE(buf, field.dataStart, field.dataEnd);
      }
    }
    if (seekPos === null) continue;
    if (seekId === ID_INFO && infoOffset === null)
      infoOffset = segmentDataStart + seekPos;
    if (seekId === ID_TRACKS && tracksOffset === null)
      tracksOffset = segmentDataStart + seekPos;
  }
  return { infoOffset, tracksOffset };
}

export function parseLacedFrames(
  buf: Uint8Array,
  lacingStart: number,
  blockEndFileOffset: number,
  bufFileOffset: number,
  lacing: number,
): RawFrame[] | null {
  if (lacingStart >= buf.length) return null;
  const frameCount = buf[lacingStart]! + 1;
  let p = lacingStart + 1;
  const sizes: number[] = [];

  if (lacing === 1) {
    // Xiph lacing
    let used = 0;
    for (let i = 0; i < frameCount - 1; i++) {
      let sz = 0;
      while (p < buf.length) {
        const b = buf[p++]!;
        sz += b;
        if (b < 255) break;
      }
      sizes.push(sz);
      used += sz;
    }
    const dataFileStart = bufFileOffset + p;
    sizes.push(blockEndFileOffset - dataFileStart - used);
  } else if (lacing === 2) {
    // Fixed-size lacing
    const dataFileStart = bufFileOffset + p;
    const total = blockEndFileOffset - dataFileStart;
    if (total <= 0 || total % frameCount !== 0) return null;
    const each = total / frameCount;
    for (let i = 0; i < frameCount; i++) sizes.push(each);
  } else if (lacing === 3) {
    // EBML lacing
    const first = readEbmlVint(buf, p);
    if (!first || first.unknown) return null;
    p += first.length;
    let cur = first.value;
    sizes.push(cur);
    let used = cur;
    for (let i = 1; i < frameCount - 1; i++) {
      const diffVint = readEbmlVint(buf, p);
      if (!diffVint || diffVint.unknown) return null;
      p += diffVint.length;
      const bias = Math.pow(2, diffVint.length * 7 - 1) - 1;
      cur += diffVint.value - bias;
      sizes.push(cur);
      used += cur;
    }
    const dataFileStart = bufFileOffset + p;
    sizes.push(blockEndFileOffset - dataFileStart - used);
  } else {
    return null;
  }

  let cursor = bufFileOffset + p;
  const frames: RawFrame[] = [];
  for (const size of sizes) {
    if (!(size > 0) || cursor + size > blockEndFileOffset) return null;
    frames.push({ offset: cursor, size });
    cursor += size;
  }
  return cursor === blockEndFileOffset ? frames : null;
}
