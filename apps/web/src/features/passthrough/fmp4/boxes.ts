/**
 * ISO BMFF box 寫入工具。輸出必須確定（附錄 F §2「片段必須可重現」）：不寫時間、亂數，
 * 同樣的輸入永遠得到同樣的位元組。
 */
export type Bytes = Uint8Array<ArrayBuffer>;

export class ByteWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;

  u8(value: number) {
    return this.raw(Uint8Array.of(value & 0xff));
  }
  u16(value: number) {
    const out = new Uint8Array(2);
    new DataView(out.buffer).setUint16(0, value);
    return this.raw(out);
  }
  u24(value: number) {
    return this.raw(
      Uint8Array.of((value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff),
    );
  }
  u32(value: number) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value >>> 0);
    return this.raw(out);
  }
  i32(value: number) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setInt32(0, value);
    return this.raw(out);
  }
  u64(value: number) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError("u64 超出範圍");
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(value));
    return this.raw(out);
  }
  zeros(count: number) {
    return this.raw(new Uint8Array(count));
  }
  ascii(text: string) {
    return this.raw(Uint8Array.from(text, (c) => c.charCodeAt(0)));
  }
  raw(bytes: Uint8Array) {
    this.chunks.push(bytes);
    this.length += bytes.byteLength;
    return this;
  }
  get byteLength() {
    return this.length;
  }
  bytes(): Bytes {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}

export function box(type: string, ...children: Uint8Array[]): Bytes {
  const size = 8 + children.reduce((sum, c) => sum + c.byteLength, 0);
  const w = new ByteWriter().u32(size).ascii(type);
  for (const child of children) w.raw(child);
  return w.bytes();
}

export function fullBox(
  type: string,
  version: number,
  flags: number,
  ...children: Uint8Array[]
): Bytes {
  return box(
    type,
    new ByteWriter().u8(version).u24(flags).bytes(),
    ...children,
  );
}

export function concat(...parts: Uint8Array[]): Bytes {
  const w = new ByteWriter();
  for (const part of parts) w.raw(part);
  return w.bytes();
}
