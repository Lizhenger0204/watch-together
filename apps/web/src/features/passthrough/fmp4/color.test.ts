import { describe, expect, it } from "vitest";
import { parseMoov } from "../timeline/mp4-reader";
import { initSegment } from "./init";
import {
  COLOR_UNSPECIFIED,
  encodeColrBox,
  fromVideoColorSpace,
  mergeColorInfo,
  normalizeColorInfo,
  parseColrBox,
  sameColorInfo,
  toVideoColorSpaceInit,
} from "./color";

describe("fMP4 color helpers (BUG-014)", () => {
  it("round-trips nclx colr boxes for BT.709, BT.601, BT.2020 and full range", () => {
    const cases = [
      { primaries: 1, transfer: 1, matrix: 1, fullRange: false },
      { primaries: 1, transfer: 1, matrix: 1, fullRange: true },
      { primaries: 6, transfer: 6, matrix: 6, fullRange: false },
      { primaries: 9, transfer: 16, matrix: 9, fullRange: false },
    ];
    for (const color of cases) {
      const boxBytes = encodeColrBox(color);
      expect(boxBytes).not.toBeNull();
      // 8-byte header + 11-byte nclx payload = 19 bytes
      expect(boxBytes!.byteLength).toBe(19);
      expect(String.fromCharCode(...boxBytes!.subarray(4, 8))).toBe("colr");
      expect(parseColrBox(boxBytes!.subarray(8))).toEqual(color);
    }
  });

  it("omits colr box when all fields are unspecified or absent", () => {
    expect(encodeColrBox(null)).toBeNull();
    expect(encodeColrBox({})).toBeNull();
    expect(
      encodeColrBox({
        primaries: COLOR_UNSPECIFIED,
        transfer: COLOR_UNSPECIFIED,
        matrix: COLOR_UNSPECIFIED,
      }),
    ).toBeNull();
    expect(
      normalizeColorInfo({ primaries: -1, transfer: 70000, matrix: 2 }),
    ).toBeNull();
  });

  it("ignores non-nclx and truncated colr payloads", () => {
    expect(parseColrBox(new Uint8Array(10))).toBeNull();
    const icc = new Uint8Array(12);
    icc.set([..."rICC"].map((c) => c.charCodeAt(0)));
    expect(parseColrBox(icc)).toBeNull();
  });

  it("converts between WebCodecs VideoColorSpace and CICP codes", () => {
    const bt709 = fromVideoColorSpace({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });
    expect(bt709).toEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: false,
    });
    expect(toVideoColorSpaceInit(bt709)).toEqual({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });

    const hdr = fromVideoColorSpace({
      primaries: "bt2020",
      transfer: "smpte2084",
      matrix: "bt2020-ncl",
      fullRange: false,
    });
    expect(hdr).toEqual({
      primaries: 9,
      transfer: 16,
      matrix: 9,
      fullRange: false,
    });
    expect(toVideoColorSpaceInit(hdr)).toEqual({
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: false,
    });

    expect(
      fromVideoColorSpace({
        primaries: null,
        transfer: null,
        matrix: null,
        fullRange: null,
      }),
    ).toBeNull();
  });

  it("merges missing fields from fallbacks without overriding primary values", () => {
    expect(
      mergeColorInfo(
        { primaries: 1, matrix: 1 },
        { primaries: 6, transfer: 1, matrix: 6, fullRange: true },
      ),
    ).toEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: true,
    });
    expect(mergeColorInfo(null, undefined)).toBeUndefined();
  });

  it("compares normalized color info reliably", () => {
    expect(sameColorInfo(undefined, null)).toBe(true);
    expect(
      sameColorInfo(
        { primaries: 1, transfer: COLOR_UNSPECIFIED },
        { primaries: 1 },
      ),
    ).toBe(true);
    expect(
      sameColorInfo(
        { primaries: 1, fullRange: false },
        { primaries: 1, fullRange: true },
      ),
    ).toBe(false);
  });

  it("parses colr box from MP4 moov stsd sample entry via parseMoov", () => {
    const init = initSegment(
      {
        kind: "video",
        format: "avc1",
        width: 1280,
        height: 720,
        config: Uint8Array.of(1, 0x64, 0, 0x2a, 0xff, 0xe0, 0),
        color: { primaries: 9, transfer: 1, matrix: 9, fullRange: false },
      },
      90000,
    );
    // Skip ftyp box (24 bytes) to pass moov directly to parseMoov
    const ftypSize = new DataView(init.buffer, init.byteOffset).getUint32(0);
    const tracks = parseMoov(init.subarray(ftypSize));
    expect(tracks[0]?.entry.color).toEqual({
      primaries: 9,
      transfer: 1,
      matrix: 9,
      fullRange: false,
    });
  });
});
