import { describe, expect, it } from "vitest";
import { deriveMkvDts } from "./mkv";
import { scanMkvClusters } from "./mkv-reader";

function vint(len: number): Uint8Array {
  if (len < 0x7f) return new Uint8Array([0x80 | len]);
  if (len < 0x3fff) return new Uint8Array([0x40 | (len >> 8), len & 0xff]);
  return new Uint8Array([0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function el(id: number[], payload: Uint8Array): Uint8Array {
  return concat(new Uint8Array(id), vint(payload.length), payload);
}

function uintBytes(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  do {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  return new Uint8Array(out);
}

function simpleBlock(
  track: number,
  relTime: number,
  flags: number,
  payload: Uint8Array,
): Uint8Array {
  const t = relTime < 0 ? relTime + 0x10000 : relTime;
  return el(
    [0xa3],
    concat(
      new Uint8Array([0x80 | track, (t >> 8) & 0xff, t & 0xff, flags]),
      payload,
    ),
  );
}

function ebmlHeader(): Uint8Array {
  return el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x86], uintBytes(1)));
}

function mkvSegment(
  children: Uint8Array[],
  unknownSize = false,
): Uint8Array<ArrayBuffer> {
  const body = concat(...children);
  if (unknownSize) {
    return concat(
      ebmlHeader(),
      new Uint8Array([
        0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      ]),
      body,
    );
  }
  return concat(ebmlHeader(), el([0x18, 0x53, 0x80, 0x67], body));
}

describe("scanMkvClusters", () => {
  it("expands Xiph, Fixed-size, and EBML audio lacing across cluster boundaries with microsecond precision", async () => {
    const f1 = new Uint8Array([1, 2, 3, 4]);
    const f2 = new Uint8Array([5, 6, 7, 8, 9]);
    const f3 = new Uint8Array([10, 11, 12]);
    // Xiph lacing (flags 0x82): 3 frames -> sizes [4, 5, 3]
    const xiphPayload = concat(new Uint8Array([2, 4, 5]), f1, f2, f3);
    // Fixed-size lacing (flags 0x84): 2 frames of 4 bytes each
    const fixed1 = new Uint8Array([21, 22, 23, 24]);
    const fixed2 = new Uint8Array([25, 26, 27, 28]);
    const fixedPayload = concat(new Uint8Array([1]), fixed1, fixed2);
    // EBML lacing (flags 0x86): 3 frames of sizes [4, 6 (+2 -> bias 63 => 65 = 0xC1), 3]
    const ebml1 = new Uint8Array([31, 32, 33, 34]);
    const ebml2 = new Uint8Array([35, 36, 37, 38, 39, 40]);
    const ebml3 = new Uint8Array([41, 42, 43]);
    const ebmlPayload = concat(
      new Uint8Array([2, 0x84, 0x80 | (63 + 2)]),
      ebml1,
      ebml2,
      ebml3,
    );

    const info = el(
      [0x15, 0x49, 0xa9, 0x66],
      el([0x2a, 0xd7, 0xb1], uintBytes(1_000_000)),
    );
    const cluster1 = el(
      [0x1f, 0x43, 0xb6, 0x75],
      concat(
        el([0xe7], uintBytes(0)),
        simpleBlock(1, 0, 0x80, new Uint8Array([0xaa, 0xbb])),
        simpleBlock(2, 0, 0x82, xiphPayload),
        simpleBlock(2, 64, 0x84, fixedPayload),
      ),
    );
    const cluster2 = el(
      [0x1f, 0x43, 0xb6, 0x75],
      concat(
        el([0xe7], uintBytes(107)),
        simpleBlock(1, 0, 0x00, new Uint8Array([0xcc, 0xdd])),
        simpleBlock(2, 0, 0x86, ebmlPayload),
      ),
    );

    const blob = new Blob([mkvSegment([info, cluster1, cluster2])]);
    const res = await scanMkvClusters(blob, {
      videoTrackNumber: 1,
      audioTrackNumber: 2,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.video.timescale).toBe(1000);
    expect(res.video.samples.map((s) => s.pts)).toEqual([0, 107]);
    expect(res.audio?.timescale).toBe(1_000_000);
    const audioPts = res.audio!.samples.map((s) => s.pts);
    expect(audioPts.slice(0, 6)).toEqual([
      0,
      Math.round(64_000 / 3),
      Math.round((64_000 * 2) / 3),
      64_000,
      Math.round(64_000 + (107_000 - 64_000) / 2),
      107_000,
    ]);
    // Verify strictly increasing PTS and exact byte offsets/sizes
    for (let i = 1; i < audioPts.length; i++) {
      expect(audioPts[i]!).toBeGreaterThan(audioPts[i - 1]!);
    }
    const readFrame = async (idx: number) => {
      const s = res.audio!.samples[idx]!;
      return new Uint8Array(
        await blob.slice(s.offset, s.offset + s.size).arrayBuffer(),
      );
    };
    expect(await readFrame(0)).toEqual(f1);
    expect(await readFrame(1)).toEqual(f2);
    expect(await readFrame(2)).toEqual(f3);
    expect(await readFrame(3)).toEqual(fixed1);
    expect(await readFrame(4)).toEqual(fixed2);
    expect(await readFrame(5)).toEqual(ebml1);
    expect(await readFrame(6)).toEqual(ebml2);
    expect(await readFrame(7)).toEqual(ebml3);
  });

  it("supports non-1ms TimestampScale, CodecDelay, BlockGroup keyframes, unknown-size clusters, and Header Stripping", async () => {
    // TimestampScale = 100,000 ns (0.1 ms per tick)
    const info = el(
      [0x15, 0x49, 0xa9, 0x66],
      el([0x2a, 0xd7, 0xb1], uintBytes(100_000)),
    );
    const headerStrip = el(
      [0x6d, 0x80],
      el(
        [0x62, 0x40],
        el(
          [0x50, 0x34],
          concat(
            el([0x42, 0x54], uintBytes(3)), // Header Stripping
            el([0x42, 0x55], new Uint8Array([0x00, 0x00, 0x01])),
          ),
        ),
      ),
    );
    const tracks = el(
      [0x16, 0x54, 0xae, 0x6b],
      concat(
        el(
          [0xae],
          concat(
            el([0xd7], uintBytes(1)),
            el([0x23, 0xe3, 0x83], uintBytes(40_000_000)),
            headerStrip,
          ),
        ),
        el(
          [0xae],
          concat(
            el([0xd7], uintBytes(2)),
            el([0x56, 0xaa], uintBytes(6_500_000)), // Opus 6.5ms CodecDelay
          ),
        ),
      ),
    );
    // BlockGroup without ReferenceBlock => keyframe; with ReferenceBlock => non-keyframe
    const bgKey = el(
      [0xa0],
      el([0xa1], new Uint8Array([0x81, 0x00, 0x00, 0x00, 0xde, 0xad])),
    );
    const bgDelta = el(
      [0xa0],
      concat(
        el([0xa1], new Uint8Array([0x81, 0x01, 0x90, 0x00, 0xbe, 0xef])), // 400 ticks * 0.1ms = 40ms
        el([0xfb], uintBytes(0)),
      ),
    );
    const unknownCluster = concat(
      new Uint8Array([
        0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      ]),
      el([0xe7], uintBytes(0)),
      bgKey,
      bgDelta,
      simpleBlock(2, 65, 0x80, new Uint8Array([0x11, 0x22])), // 6.5ms - 6.5ms CodecDelay = 0
    );

    const blob = new Blob([mkvSegment([info, tracks, unknownCluster], true)]);
    const res = await scanMkvClusters(blob, {
      videoTrackNumber: 1,
      audioTrackNumber: 2,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.video.timescale).toBe(1_000_000);
    expect(res.video.headerPrefix).toEqual(new Uint8Array([0x00, 0x00, 0x01]));
    expect(
      res.video.samples.map((s) => ({ pts: s.pts, key: s.key, size: s.size })),
    ).toEqual([
      { pts: 0, key: true, size: 5 },
      { pts: 40_000, key: false, size: 5 },
    ]);
    expect(res.audio?.samples[0]?.pts).toBe(0);
  });

  it("rejects encrypted or zlib-compressed MKV tracks with specific reasons", async () => {
    const makeWithEnc = (type: number, algo: number) => {
      const tracks = el(
        [0x16, 0x54, 0xae, 0x6b],
        el(
          [0xae],
          concat(
            el([0xd7], uintBytes(1)),
            el(
              [0x6d, 0x80],
              el(
                [0x62, 0x40],
                concat(
                  el([0x50, 0x33], uintBytes(type)),
                  el([0x50, 0x34], el([0x42, 0x54], uintBytes(algo))),
                ),
              ),
            ),
          ),
        ),
      );
      const cluster = el(
        [0x1f, 0x43, 0xb6, 0x75],
        concat(
          el([0xe7], uintBytes(0)),
          simpleBlock(1, 0, 0x80, new Uint8Array([1])),
        ),
      );
      return new Blob([mkvSegment([tracks, cluster])]);
    };

    expect(
      await scanMkvClusters(makeWithEnc(1, 0), {
        videoTrackNumber: 1,
        audioTrackNumber: null,
      }),
    ).toEqual({ ok: false, reason: "mkv-encrypted" });

    expect(
      await scanMkvClusters(makeWithEnc(0, 0), {
        videoTrackNumber: 1,
        audioTrackNumber: null,
      }),
    ).toEqual({ ok: false, reason: "mkv-content-encoding" });
  });

  it("derives valid monotonic DTS when B-frame reorder depth increases after GOP 5", () => {
    const samples: {
      dts: null;
      cts: number;
      duration: null;
      size: number;
      key: boolean;
    }[] = [];
    let t = 0;
    for (let g = 0; g < 5; g++) {
      for (let f = 0; f < 4; f++) {
        samples.push({
          dts: null,
          cts: t,
          duration: null,
          size: 1000,
          key: f === 0,
        });
        t += 40;
      }
    }
    samples.push(
      { dts: null, cts: t, duration: null, size: 1000, key: true },
      { dts: null, cts: t + 80, duration: null, size: 1000, key: false },
      { dts: null, cts: t + 40, duration: null, size: 1000, key: false },
      { dts: null, cts: t + 120, duration: null, size: 1000, key: false },
    );
    const res = deriveMkvDts(samples, { ticksPerMs: 1, defaultDuration: 40 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.delay).toBe(40);
    for (const s of res.samples) expect(s.dts).toBeLessThanOrEqual(s.pts);
    for (let i = 1; i < res.samples.length; i++) {
      expect(res.samples[i]!.dts).toBe(
        res.samples[i - 1]!.dts + res.samples[i - 1]!.duration,
      );
    }
  });
});
