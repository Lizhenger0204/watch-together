import { describe, expect, it } from "vitest";
import {
  findEntries,
  firstEntryInTime,
  isRandomAccessCandidate,
  leadingPictures,
  nalUnitTypes,
} from "./entries";
import {
  audioRange,
  commonInterval,
  packagingOffsetSeconds,
  videoRange,
} from "./interval";
import { deriveMkvDts, mkvAudioTimeline } from "./mkv";

describe("deriveMkvDts", () => {
  const vfrB = [0, 100, 33, 66, 200, 133, 166].map((cts, i) => ({
    dts: null,
    cts,
    duration: null,
    size: 1,
    key: i === 0,
  }));

  it("derives DTS from sorted PTS minus the smallest delay that keeps DTS ≤ PTS (VFR + B-frames)", () => {
    const result = deriveMkvDts(vfrB, { ticksPerMs: 1, defaultDuration: 33 });
    expect(result).toMatchObject({ ok: true, delay: 34 });
    if (!result.ok) return;
    expect(result.samples.map((s) => s.dts)).toEqual([
      -34, -1, 32, 66, 99, 132, 166,
    ]);
    expect(result.samples.map((s) => s.duration)).toEqual([
      33, 33, 34, 33, 33, 34, 33,
    ]);
    for (const s of result.samples) expect(s.dts).toBeLessThanOrEqual(s.pts);
  });

  it("rejects duplicate PTS, reorder deeper than 16, and block durations that disagree with DTS", () => {
    expect(
      deriveMkvDts([...vfrB, { ...vfrB[1]! }], {
        ticksPerMs: 1,
        defaultDuration: 33,
      }),
    ).toMatchObject({
      reason: "mkv-duplicate-pts",
    });
    const deep = Array.from({ length: 20 }, (_, i) => ({
      dts: null,
      cts: i === 0 ? 0 : i === 1 ? 19 * 40 : (i - 1) * 40,
      duration: null,
      size: 1,
      key: i === 0,
    }));
    expect(
      deriveMkvDts(deep, { ticksPerMs: 1, defaultDuration: 40 }),
    ).toMatchObject({ reason: "mkv-reorder-depth" });
    const wrong = vfrB.map((s) => ({ ...s, duration: 50 }));
    expect(
      deriveMkvDts(wrong, { ticksPerMs: 1, defaultDuration: 33 }),
    ).toMatchObject({
      reason: "mkv-duration-mismatch",
    });
  });

  it("derives audio durations from block spacing", () => {
    const audio = [0, 21, 42].map((cts) => ({
      dts: null,
      cts,
      duration: null,
      size: 1,
      key: true,
    }));
    expect(mkvAudioTimeline(audio, 21)).toMatchObject({
      ok: true,
      samples: [{ duration: 21 }, { duration: 21 }, { duration: 21 }],
    });
  });
});

describe("entries", () => {
  const nal = (...units: number[][]) =>
    Uint8Array.from(units.flatMap((u) => [0, 0, 0, u.length, ...u]));

  it("parses length-prefixed NAL unit types for AVC and HEVC", () => {
    expect(nalUnitTypes(nal([0x09, 0xf0], [0x65, 1, 2]), 4, "avc")).toEqual([
      9, 5,
    ]);
    expect(nalUnitTypes(nal([0x40, 1], [0x26, 1]), 4, "hevc")).toEqual([
      32, 19,
    ]);
    expect(nalUnitTypes(Uint8Array.from([0, 0, 0, 9, 1]), 4, "avc")).toBeNull();
  });

  it("treats only IDR as an H.264 candidate and IRAP (16–21) as HEVC candidates", () => {
    expect(isRandomAccessCandidate([7, 8, 5], "avc")).toBe(true);
    expect(isRandomAccessCandidate([1], "avc")).toBe(false);
    for (const t of [16, 19, 20, 21])
      expect(isRandomAccessCandidate([32, 33, 34, t], "hevc")).toBe(true);
    expect(isRandomAccessCandidate([1], "hevc")).toBe(false);
  });

  it("rejects leading pictures for H.264, but accepts CRA with RASL and IDR_W_RADL for HEVC", () => {
    // 解碼順序：IDR_N_LP(0) TRAIL(40) | CRA(160) RASL(80) RASL(120) TRAIL(200) | IDR_W_RADL(320) RADL(280) TRAIL(360)
    const samples = [
      { pts: 0, candidate: true },
      { pts: 40, candidate: false },
      { pts: 160, candidate: true },
      { pts: 80, candidate: false },
      { pts: 120, candidate: false },
      { pts: 200, candidate: false },
      { pts: 320, candidate: true },
      { pts: 280, candidate: false },
      { pts: 360, candidate: false },
    ];
    expect(findEntries(samples, "avc")).toEqual([0]);
    expect(findEntries(samples, "hevc")).toEqual([0, 2, 6]);
    expect([...leadingPictures(samples, 2)]).toEqual([3, 4]);
  });

  it("requires the first entry within 10 seconds of the start", () => {
    expect(firstEntryInTime([0, 30_000], 0, 1000)).toBe(true);
    expect(firstEntryInTime([10_001], 0, 1000)).toBe(false);
    expect(firstEntryInTime([], 0, 1000)).toBe(false);
  });
});

describe("common interval and packaging offset", () => {
  const v = [
    { dts: -40, pts: 0, duration: 40, size: 1, key: true },
    { dts: 0, pts: 40, duration: 40, size: 1, key: false },
  ];

  it("trims head and tail to the common overlap when within 1 second", () => {
    const video = videoRange(v, 0, 1000);
    expect(video).toEqual({ start: 0, end: 0.08 });
    const audio = audioRange(
      [{ dts: 0, pts: 0, duration: 21, size: 1, key: true }],
      1000,
      null,
      60,
    );
    expect(commonInterval(video, audio, 0.021)).toEqual({
      ok: true,
      interval: { start: 0, end: 0.06, audioStart: 0, audioEnd: 0.06 },
    });
    // 音訊晚 50 ms 開始、早 50 ms 結束：共同區間裁齊，並以音訊 appendWindow 對齊頭尾。
    expect(
      commonInterval({ start: 0, end: 60 }, { start: 0.05, end: 59.95 }, 0.021),
    ).toEqual({
      ok: true,
      interval: { start: 0.05, end: 59.95, audioStart: 0.05, audioEnd: 59.95 },
    });
    // 音訊比影像早 50 ms 開始、晚 50 ms 結束：以影像範圍裁掉音訊多出的頭尾。
    expect(
      commonInterval({ start: 0.05, end: 59.95 }, { start: 0, end: 60 }, 0.021),
    ).toEqual({
      ok: true,
      interval: { start: 0.05, end: 59.95, audioStart: 0.05, audioEnd: 59.95 },
    });
  });

  it("fails when head or tail differs by more than 1 second, or overlap is empty", () => {
    expect(
      commonInterval({ start: 0, end: 30 }, { start: 1.05, end: 30 }, 0.021),
    ).toMatchObject({
      ok: false,
      reason: "interval-start-mismatch",
    });
    expect(
      commonInterval({ start: 0, end: 30 }, { start: 0, end: 28 }, 0.021),
    ).toMatchObject({
      ok: false,
      reason: "interval-end-mismatch",
    });
    expect(
      commonInterval({ start: 0, end: 0.5 }, { start: 0.6, end: 1.1 }, 0.021),
    ).toMatchObject({
      ok: false,
      reason: "interval-empty",
    });
  });

  it("uses a whole-second offset covering the most negative DTS of any track", () => {
    expect(packagingOffsetSeconds([{ samples: v, timescale: 1000 }])).toBe(1);
    expect(
      packagingOffsetSeconds([{ samples: v.slice(1), timescale: 1000 }]),
    ).toBe(0);
  });
});

describe("analyzeMp4 offset range", () => {
  it("rejects a composition offset that does not fit trun v1 (signed 32-bit)", async () => {
    const { analyzeMp4 } = await import("./analyze");
    const idr = Uint8Array.of(0, 0, 0, 2, 0x65, 0);
    const result = await analyzeMp4(
      {
        codec: "avc",
        lengthSize: 4,
        timescale: 1000,
        samples: [
          { dts: 0, cts: 2 ** 31 + 10, duration: 40, size: 6, key: true },
        ],
        sampleData: async () => idr,
        edits: [],
        movieTimescale: 1000,
      },
      null,
      1000,
    );
    expect(result).toEqual({ ok: false, reason: "cts-offset-range" });
    // 下限 −2^31 本身是合法的。
    const lowest = await analyzeMp4(
      {
        codec: "avc",
        lengthSize: 4,
        timescale: 1000,
        samples: [{ dts: 2 ** 31, cts: 0, duration: 40, size: 6, key: true }],
        sampleData: async () => idr,
        edits: [],
        movieTimescale: 1000,
      },
      null,
      1000,
    );
    // 封裝後 trun 讀回 −2^31。
    expect(lowest).toMatchObject({ ok: true });
    if (lowest.ok) {
      const { mediaSegment } = await import("../fmp4/segment");
      const s0 = lowest.timeline.video.samples[0]!;
      const seg = mediaSegment(1, [{ ...s0, data: idr }], 0);
      const view = new DataView(seg.buffer);
      expect(view.getInt32(68 + 20 + 12)).toBe(-0x80000000);
    }
    const audio = await analyzeMp4(
      {
        codec: "avc",
        lengthSize: 4,
        timescale: 1000,
        samples: [{ dts: 0, cts: 0, duration: 40, size: 6, key: true }],
        sampleData: async () => idr,
        edits: [],
        movieTimescale: 1000,
      },
      {
        timescale: 1000,
        samples: [
          { dts: 0, cts: 2 ** 31 + 1, duration: 21, size: 1, key: true },
        ],
        edits: [],
        frameTicks: 21,
      },
      1000,
    );
    expect(audio).toEqual({ ok: false, reason: "cts-offset-range" });
  });

  it("trusts container key flags without reading sample payloads, even when keyframe gaps exceed 10s", async () => {
    const { analyzeMkv, analyzeMp4 } = await import("./analyze");
    const sparseKeySamples = Array.from({ length: 21 }, (_, i) => ({
      dts: null,
      cts: i * 1000,
      duration: null,
      size: 6,
      key: i === 0 || i === 15 || i === 20,
    }));
    let readCount = 0;
    const mkvResult = await analyzeMkv(
      {
        codec: "hevc",
        lengthSize: 4,
        timescale: 1000,
        samples: sparseKeySamples,
        sampleData: async () => {
          readCount++;
          throw new Error("should not read sample payloads during analysis");
        },
        defaultDuration: 1000,
        ticksPerMs: 1,
      },
      null,
    );
    expect(mkvResult.ok).toBe(true);
    expect(readCount).toBe(0);
    if (mkvResult.ok)
      expect(mkvResult.timeline.video.entries).toEqual([0, 15, 20]);

    const mp4SamplesList = Array.from({ length: 21 }, (_, i) => ({
      dts: i * 1000,
      cts: i * 1000,
      duration: 1000,
      size: 6,
      key: i === 0 || i === 12,
    }));
    const mp4Result = await analyzeMp4(
      {
        codec: "avc",
        timescale: 1000,
        samples: mp4SamplesList,
        sampleData: async () => {
          readCount++;
          throw new Error("should not read sample payloads during analysis");
        },
        edits: [],
        movieTimescale: 1000,
      },
      null,
      1000,
    );
    expect(mp4Result.ok).toBe(true);
    expect(readCount).toBe(0);
    if (mp4Result.ok) expect(mp4Result.timeline.video.entries).toEqual([0, 12]);

    const noKeySamples = Array.from({ length: 5 }, (_, i) => ({
      dts: null,
      cts: i * 1000,
      duration: null,
      size: 6,
      key: false,
    }));
    const noKeyResult = await analyzeMkv(
      {
        codec: "hevc",
        timescale: 1000,
        samples: noKeySamples,
        defaultDuration: 1000,
        ticksPerMs: 1,
      },
      null,
    );
    expect(noKeyResult).toEqual({ ok: false, reason: "no-entry" });
  });
});
