import { describe, expect, it } from "vitest";
import { box, ByteWriter, fullBox } from "../fmp4/boxes";
import { parseMoov } from "./mp4-reader";

const u32s = (...values: number[]) => {
  const w = new ByteWriter();
  for (const v of values) w.u32(v);
  return w.bytes();
};

function moov(stbl: Uint8Array[]) {
  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    new ByteWriter().u32(0).u32(0).u32(1000).u32(0).zeros(80).bytes(),
  );
  const tkhd = fullBox(
    "tkhd",
    0,
    3,
    new ByteWriter().u32(0).u32(0).u32(1).zeros(68).bytes(),
  );
  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    new ByteWriter().u32(0).u32(0).u32(90000).u32(0).u32(0).bytes(),
  );
  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    new ByteWriter().u32(0).ascii("vide").zeros(13).bytes(),
  );
  const stsd = fullBox(
    "stsd",
    0,
    0,
    u32s(1),
    box(
      "avc1",
      new Uint8Array(78),
      box("avcC", Uint8Array.of(1, 0x64, 0, 0x1f, 0xff)),
    ),
  );
  return box(
    "moov",
    mvhd,
    box(
      "trak",
      tkhd,
      box("mdia", mdhd, hdlr, box("minf", box("stbl", stsd, ...stbl))),
    ),
  );
}

const stts = (count: number, delta: number) =>
  fullBox("stts", 0, 0, u32s(1, count, delta));
const stsz = (...sizes: number[]) =>
  fullBox("stsz", 0, 0, u32s(0, sizes.length, ...sizes));
const stsc = (...runs: [number, number, number][]) =>
  fullBox("stsc", 0, 0, u32s(runs.length, ...runs.flat()));
const stco = (...offsets: number[]) =>
  fullBox("stco", 0, 0, u32s(offsets.length, ...offsets));

describe("parseMoov edge cases", () => {
  it("reads ctts version 0 as unsigned and version 1 as signed", () => {
    const base = [stts(2, 3000), stsz(10, 20), stsc([1, 2, 1]), stco(100)];
    const v0 = parseMoov(
      moov([...base, fullBox("ctts", 0, 0, u32s(1, 2, 0x80000001))]),
    )[0]!;
    expect(v0.samples[0]!.cts).toBe(0x80000001);
    const v1 = parseMoov(
      moov([...base, fullBox("ctts", 1, 0, u32s(1, 2, 0xfffffc18))]),
    )[0]!;
    expect(v1.samples[1]!.cts).toBe(3000 - 1000);
  });

  it("supports 4/8/16-bit stz2, rejects other widths", () => {
    const stz2 = (field: number, payload: number[]) =>
      fullBox(
        "stz2",
        0,
        0,
        new ByteWriter()
          .u24(0)
          .u8(field)
          .u32(2)
          .raw(Uint8Array.from(payload))
          .bytes(),
      );
    const common = [stts(2, 3000), stsc([1, 2, 1]), stco(0)];
    expect(
      parseMoov(moov([...common, stz2(4, [0x3a])]))[0]!.samples.map(
        (s) => s.size,
      ),
    ).toEqual([3, 10]);
    expect(
      parseMoov(moov([...common, stz2(8, [5, 6])]))[0]!.samples.map(
        (s) => s.size,
      ),
    ).toEqual([5, 6]);
    expect(
      parseMoov(moov([...common, stz2(16, [0, 5, 1, 0])]))[0]!.samples.map(
        (s) => s.size,
      ),
    ).toEqual([5, 256]);
    expect(() => parseMoov(moov([...common, stz2(7, [1])]))).toThrow("stz2");
  });

  it("maps two stsc runs onto chunk offsets and treats a missing stss as all sync", () => {
    const t = parseMoov(
      moov([
        stts(3, 3000),
        stsz(1, 2, 3),
        stsc([1, 2, 1], [2, 1, 1]),
        stco(100, 500),
      ]),
    )[0]!;
    expect(t.samples.map((s) => s.offset)).toEqual([100, 101, 500]);
    expect(t.samples.every((s) => s.key)).toBe(true);
  });

  it("accepts co64 above 4 GiB and rejects offsets beyond the safe integer range", () => {
    const co64 = (hi: number, lo: number) =>
      fullBox("co64", 0, 0, u32s(1, hi, lo));
    const ok = parseMoov(
      moov([stts(1, 3000), stsz(9), stsc([1, 1, 1]), co64(1, 16)]),
    )[0]!;
    expect(ok.samples[0]!.offset).toBe(2 ** 32 + 16);
    expect(() =>
      parseMoov(
        moov([stts(1, 3000), stsz(9), stsc([1, 1, 1]), co64(0x00400000, 0)]),
      ),
    ).toThrow("co64");
  });

  it("rejects a change of sample description mid-stream", () => {
    expect(() =>
      parseMoov(
        moov([
          stts(2, 3000),
          stsz(1, 1),
          stsc([1, 1, 1], [2, 1, 2]),
          stco(0, 1),
        ]),
      ),
    ).toThrow("sample entry");
  });

  it("skips non-AV tracks (subtitles/timecode) even with multiple sample entries, and isolates broken audio tracks", () => {
    const mvhd = fullBox(
      "mvhd",
      0,
      0,
      new ByteWriter().u32(0).u32(0).u32(1000).u32(0).zeros(80).bytes(),
    );
    const makeTrak = (id: number, handler: string, stblBoxes: Uint8Array[]) => {
      const tkhd = fullBox(
        "tkhd",
        0,
        3,
        new ByteWriter().u32(0).u32(0).u32(id).zeros(68).bytes(),
      );
      const mdhd = fullBox(
        "mdhd",
        0,
        0,
        new ByteWriter().u32(0).u32(0).u32(90000).u32(0).u32(0).bytes(),
      );
      const hdlr = fullBox(
        "hdlr",
        0,
        0,
        new ByteWriter().u32(0).ascii(handler).zeros(13).bytes(),
      );
      return box(
        "trak",
        tkhd,
        box("mdia", mdhd, hdlr, box("minf", box("stbl", ...stblBoxes))),
      );
    };
    const videoStsd = fullBox(
      "stsd",
      0,
      0,
      u32s(1),
      box(
        "avc1",
        new Uint8Array(78),
        box("avcC", Uint8Array.of(1, 0x64, 0, 0x1f, 0xff)),
      ),
    );
    const subStsd = fullBox(
      "stsd",
      0,
      0,
      u32s(1),
      box("tx3g", new Uint8Array(8)),
    );
    const brokenAudioStsd = fullBox("stsd", 0, 0, u32s(0)); // empty stsd

    const combined = box(
      "moov",
      mvhd,
      makeTrak(1, "vide", [
        videoStsd,
        stts(1, 3000),
        stsz(10),
        stsc([1, 1, 1]),
        stco(100),
      ]),
      // Subtitle track with multiple sample entries: must be skipped cleanly
      makeTrak(2, "sbtl", [
        subStsd,
        stts(2, 3000),
        stsz(1, 1),
        stsc([1, 1, 1], [2, 1, 2]),
        stco(0, 1),
      ]),
      // Broken audio track: must not throw and should preserve soun track presence
      makeTrak(3, "soun", [
        brokenAudioStsd,
        stts(1, 1024),
        stsz(4),
        stsc([1, 1, 1]),
        stco(200),
      ]),
    );

    const tracks = parseMoov(combined);
    expect(tracks.map((t) => t.handler)).toEqual(["vide", "soun"]);
    expect(tracks[0]!.samples).toHaveLength(1);
    expect(tracks[1]!.entry.format).toBe("unknown");
    expect(tracks[1]!.samples).toHaveLength(0);
  });
});
