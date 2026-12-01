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
import { mp4AudioTimeline, mp4VideoTimeline, parseEditList } from "./mp4";
import type { SourceSample } from "./types";

/** 解碼順序的 (cts, key)，每格固定時長，DTS 由 0 起連續。 */
function mp4Samples(
  cts: number[],
  duration: number,
  keys: number[] = [0],
): SourceSample[] {
  return cts.map((c, i) => ({
    dts: i * duration,
    cts: c,
    duration,
    size: 100,
    key: keys.includes(i),
  }));
}

describe("parseEditList", () => {
  it("accepts no edit, one media edit, and an empty edit before one media edit", () => {
    expect(parseEditList([], 1000, 90000)).toEqual({
      ok: true,
      edit: { empty: 0, mediaTime: 0, length: null },
    });
    expect(
      parseEditList(
        [{ segmentDuration: 2000, mediaTime: 3000, mediaRate: 1 }],
        1000,
        90000,
      ),
    ).toEqual({
      ok: true,
      edit: { empty: 0, mediaTime: 3000, length: 180000 },
    });
    expect(
      parseEditList(
        [
          { segmentDuration: 500, mediaTime: -1, mediaRate: 1 },
          { segmentDuration: 0, mediaTime: 0, mediaRate: 1 },
        ],
        1000,
        48000,
      ),
    ).toEqual({ ok: true, edit: { empty: 24000, mediaTime: 0, length: null } });
  });

  it("rejects multiple media edits, a middle empty edit, rate ≠ 1, and inexact timescale conversion", () => {
    const m = { segmentDuration: 1000, mediaTime: 0, mediaRate: 1 };
    expect(parseEditList([m, m], 1000, 1000)).toMatchObject({
      ok: false,
      reason: "edit-multiple",
    });
    expect(
      parseEditList([m, { ...m, mediaTime: -1 }], 1000, 1000),
    ).toMatchObject({ ok: false });
    expect(parseEditList([{ ...m, mediaRate: 2 }], 1000, 1000)).toMatchObject({
      reason: "edit-rate",
    });
    // 空白段要平移時間戳，必須是整數 tick；段長可以不是（44.1 kHz 的 1001 ms）。
    expect(
      parseEditList(
        [{ segmentDuration: 1, mediaTime: -1, mediaRate: 1 }, m],
        600,
        1000,
      ),
    ).toMatchObject({ reason: "edit-empty-not-integer" });
    expect(
      parseEditList([{ ...m, segmentDuration: 1001 }], 1000, 44100),
    ).toEqual({
      ok: true,
      edit: { empty: 0, mediaTime: 0, length: 44144.1 },
    });
  });
});

describe("mp4VideoTimeline", () => {
  // VFR 不影響 shift；這裡用 B 幀：I(80) P(240) B(160)，ctts 位移 80。
  const samples = mp4Samples([80, 240, 160, 400, 320], 80);

  it("shifts by E − M so the first entry lands at the empty-edit start", () => {
    const result = mp4VideoTimeline(
      samples,
      [{ segmentDuration: 5, mediaTime: 80, mediaRate: 1 }],
      1,
      80,
      80,
      () => false,
    );
    // segmentDuration 5 s × 80 = 400 ticks ⇒ covers [80, 480).
    expect(result).toMatchObject({ ok: true, editStart: 0, editEnd: 400 });
    if (!result.ok) return;
    expect(result.samples.map((s) => [s.dts, s.pts])).toEqual([
      [-80, 0],
      [0, 160],
      [80, 80],
      [160, 320],
      [240, 240],
    ]);
  });

  it("keeps source timing when there is no edit list", () => {
    const result = mp4VideoTimeline(samples, [], 1000, 80, 80, () => false);
    expect(result.ok && result.samples[0]).toMatchObject({ dts: 0, pts: 80 });
  });

  it("rejects an edit that ends inside P even though B (which references P) is inside: I → P → B", () => {
    // 每格 40 ms，I(0) P(80) B(40)，edit 終點 80 ms。
    const ipb = mp4Samples([0, 80, 40], 40);
    expect(
      mp4VideoTimeline(
        ipb,
        [{ segmentDuration: 80, mediaTime: 0, mediaRate: 1 }],
        1000,
        1000,
        0,
        () => false,
      ),
    ).toEqual({ ok: false, reason: "edit-video-trims-frame" });
    expect(
      mp4VideoTimeline(
        ipb,
        [{ segmentDuration: 120, mediaTime: 0, mediaRate: 1 }],
        1000,
        1000,
        0,
        () => false,
      ).ok,
    ).toBe(true);
  });

  it("rejects an edit that does not start at the first entry, and one that trims a non-leading frame", () => {
    expect(
      mp4VideoTimeline(
        samples,
        [{ segmentDuration: 0, mediaTime: 160, mediaRate: 1 }],
        1,
        80,
        80,
        () => false,
      ),
    ).toMatchObject({ reason: "edit-video-start" });
    const withLeading = mp4Samples([80, 0, 160], 80);
    expect(
      mp4VideoTimeline(
        withLeading,
        [{ segmentDuration: 0, mediaTime: 80, mediaRate: 1 }],
        1,
        80,
        80,
        (i) => i === 1,
      ).ok,
    ).toBe(true);
    expect(
      mp4VideoTimeline(
        withLeading,
        [{ segmentDuration: 0, mediaTime: 80, mediaRate: 1 }],
        1,
        80,
        80,
        () => false,
      ),
    ).toMatchObject({ reason: "edit-video-trims-frame" });
  });

  it("rejects DTS gaps between samples", () => {
    const gap: SourceSample[] = [
      { dts: 0, cts: 0, duration: 40, size: 1, key: true },
      { dts: 50, cts: 50, duration: 40, size: 1, key: false },
    ];
    expect(mp4VideoTimeline(gap, [], 1000, 1000, 0, () => false)).toMatchObject(
      { reason: "mp4-dts-gap" },
    );
  });
});

describe("mp4AudioTimeline", () => {
  const aac = mp4Samples(
    Array.from({ length: 10 }, (_, i) => i * 1024),
    1024,
    Array.from({ length: 10 }, (_, i) => i),
  );

  it("trims AAC priming at the start and less than one frame at the end", () => {
    const result = mp4AudioTimeline(
      aac,
      [{ segmentDuration: 8100, mediaTime: 2112, mediaRate: 1 }],
      48000,
      48000,
    );
    expect(result).toMatchObject({ ok: true, editStart: 0, editEnd: 8100 });
    expect(result.ok && result.samples[0]!.pts).toBe(-2112);
  });

  it("accepts audio without an edit list whose first sample starts after 0", () => {
    const late = aac.map((x) => ({
      ...x,
      dts: x.dts! + 512,
      cts: x.cts + 512,
    }));
    expect(mp4AudioTimeline(late, [], 48000, 48000)).toMatchObject({
      ok: true,
      editStart: 0,
      editEnd: null,
    });
  });

  it("rejects a tail trim of a full frame or more", () => {
    expect(
      mp4AudioTimeline(
        aac,
        [{ segmentDuration: 7000, mediaTime: 2112, mediaRate: 1 }],
        48000,
        48000,
      ),
    ).toMatchObject({ reason: "edit-audio-trims-tail" });
  });

  it("supports an empty edit before the audio (start is E, not 0)", () => {
    const result = mp4AudioTimeline(
      aac,
      [
        { segmentDuration: 500, mediaTime: -1, mediaRate: 1 },
        { segmentDuration: 0, mediaTime: 0, mediaRate: 1 },
      ],
      1000,
      48000,
    );
    expect(result).toMatchObject({ ok: true, editStart: 24000, editEnd: null });
    expect(result.ok && result.samples[0]!.pts).toBe(24000);
  });
});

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

  it("skips non-key HEVC frames when container marks keyframes, and falls back to full scan when unmarked", async () => {
    const { analyzeMkv } = await import("./analyze");
    // HEVC IDR_N_LP (NAL 20 -> 0x28), non-IRAP TRAIL (NAL 1 -> 0x02), CRA (NAL 21 -> 0x2a)
    const idr = Uint8Array.of(0, 0, 0, 2, 0x28, 0);
    const trail = Uint8Array.of(0, 0, 0, 2, 0x02, 0);
    const cra = Uint8Array.of(0, 0, 0, 2, 0x2a, 0);
    const markedSamples = Array.from({ length: 10 }, (_, i) => ({
      dts: null,
      cts: i * 1000,
      duration: null,
      size: 6,
      key: i === 0 || i === 5,
    }));
    const readMarked: number[] = [];
    const r1 = await analyzeMkv(
      {
        codec: "hevc",
        lengthSize: 4,
        timescale: 1000,
        samples: markedSamples,
        sampleData: async (i) => {
          readMarked.push(i);
          return i === 0 ? idr : i === 5 ? cra : trail;
        },
        defaultDuration: 1000,
        ticksPerMs: 1,
      },
      null,
    );
    expect(r1.ok).toBe(true);
    expect(readMarked).toEqual([0, 5]);
    if (r1.ok) expect(r1.timeline.video.entries).toEqual([0, 5]);

    // 長片只有第 0 格標 key（模擬未將 CRA 寫入 stss 的容器）：退回全掃找出 CRA。
    const unmarkedSamples = Array.from({ length: 15 }, (_, i) => ({
      dts: null,
      cts: i * 1000,
      duration: null,
      size: 6,
      key: i === 0,
    }));
    const readUnmarked: number[] = [];
    const r2 = await analyzeMkv(
      {
        codec: "hevc",
        lengthSize: 4,
        timescale: 1000,
        samples: unmarkedSamples,
        sampleData: async (i) => {
          readUnmarked.push(i);
          return i === 0 ? idr : i === 8 ? cra : trail;
        },
        defaultDuration: 1000,
        ticksPerMs: 1,
      },
      null,
    );
    expect(r2.ok).toBe(true);
    expect(readUnmarked.length).toBe(15);
    if (r2.ok) expect(r2.timeline.video.entries).toEqual([0, 8]);

    // 兩個 key（0s 與 15s）之間距超過 10 秒（如 MP4Box 把 CRA 放進 rap 而不放 stss），
    // 只補掃超標區間 0..15 找出 7s 的未標記 CRA，正常區間 15..20 仍略過非 key 樣本。
    const sparseKeySamples = Array.from({ length: 21 }, (_, i) => ({
      dts: null,
      cts: i * 1000,
      duration: null,
      size: 6,
      key: i === 0 || i === 15 || i === 20,
    }));
    const readSparse: number[] = [];
    const r3 = await analyzeMkv(
      {
        codec: "hevc",
        lengthSize: 4,
        timescale: 1000,
        samples: sparseKeySamples,
        sampleData: async (i) => {
          readSparse.push(i);
          return i === 0 || i === 15 || i === 20 ? idr : i === 7 ? cra : trail;
        },
        defaultDuration: 1000,
        ticksPerMs: 1,
      },
      null,
    );
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.timeline.video.entries).toEqual([0, 7, 15, 20]);
    expect(readSparse).not.toContain(17);
  });
});
