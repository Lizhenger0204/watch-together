import { describe, expect, it } from "vitest";
import { videoRange } from "./interval";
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

  it("accepts an edit that trims P at the tail and keeps P for B to reference: I → P → B", () => {
    // 每格 40 ms，I(0) P(80) B(40)，edit 終點 80 ms：P 在 edit 之後，照樣送出。
    const ipb = mp4Samples([0, 80, 40], 40);
    const result = mp4VideoTimeline(
      ipb,
      [{ segmentDuration: 80, mediaTime: 0, mediaRate: 1 }],
      1000,
      1000,
      0,
      () => false,
    );
    expect(result).toMatchObject({ ok: true, editStart: 0, editEnd: 80 });
    expect(result.ok && result.samples.map((s) => s.pts)).toEqual([0, 80, 40]);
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

  it("rejects an edit that trims more than 1 second off the tail", () => {
    // 每格 40 ms、共 60 格（2.4 s）。
    const long = mp4Samples(
      Array.from({ length: 60 }, (_, i) => i * 40),
      40,
    );
    const edit = (ms: number) => [
      { segmentDuration: ms, mediaTime: 0, mediaRate: 1 },
    ];
    expect(
      mp4VideoTimeline(long, edit(1400), 1000, 1000, 0, () => false).ok,
    ).toBe(true);
    expect(
      mp4VideoTimeline(long, edit(1399), 1000, 1000, 0, () => false),
    ).toEqual({ ok: false, reason: "edit-video-trims-tail" });
  });

  it("accepts an OBS recording that stopped mid B-frame group (BUG-015)", () => {
    // 實際片源：60 fps（track timescale 60）、movie timescale 1000、82714 格。
    // I(0)、P(1)，之後每組 P(+2) B(−1) B(−1)；最後一組只有 P 和一格 B，CTS 82713 缺號，
    // 最後一格 P 的呈現結束 82715 超過 edit 終點 1378566 ms = 82713.96 tick。
    const count = 82714;
    const cts = Array.from({ length: count }, (_, i) =>
      i < 2 ? i : (i - 2) % 3 === 0 ? i + 2 : i - 1,
    );
    expect(cts.slice(-2)).toEqual([82714, 82712]);
    const result = mp4VideoTimeline(
      mp4Samples(cts, 1),
      [{ segmentDuration: 1378566, mediaTime: 0, mediaRate: 1 }],
      1000,
      60,
      0,
      () => false,
    );
    expect(result).toMatchObject({ ok: true, editStart: 0 });
    if (!result.ok) return;
    expect(result.editEnd).toBeCloseTo(82713.96, 6);
    const range = videoRange(result.samples, 0, 60, result.editEnd);
    expect(range.end).toBeCloseTo(1378.566, 9);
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

  it("tolerates edit-end rounding of less than one movie tick (BUG-015)", () => {
    // 實際片源：AAC 64620 格、priming 1024，終點寫成 1378539 ms，
    // 比 sample 結束多 16 tick（0.33 ms）：收回到 sample 結束。
    const full = mp4Samples(
      Array.from({ length: 64620 }, (_, i) => i * 1024),
      1024,
    );
    const result = mp4AudioTimeline(
      full,
      [{ segmentDuration: 1378539, mediaTime: 1024, mediaRate: 1 }],
      1000,
      48000,
    );
    expect(result).toMatchObject({
      ok: true,
      editStart: 0,
      editEnd: 64620 * 1024 - 1024,
    });
    // 超出 1 個 movie tick（48 tick）以上仍然拒絕。
    expect(
      mp4AudioTimeline(
        aac,
        [{ segmentDuration: 193, mediaTime: 1024, mediaRate: 1 }],
        1000,
        48000,
      ),
    ).toMatchObject({ reason: "edit-audio-past-end" });
    // 片尾裁掉「1 格 ＋ 不到 1 個 movie tick」視為捨入誤差；滿 1 格 ＋ 1 tick 才拒絕。
    expect(
      mp4AudioTimeline(
        aac,
        [{ segmentDuration: 192 - 22, mediaTime: 1024, mediaRate: 1 }],
        1000,
        48000,
      ).ok,
    ).toBe(true);
    expect(
      mp4AudioTimeline(
        aac,
        [{ segmentDuration: 192 - 23, mediaTime: 1024, mediaRate: 1 }],
        1000,
        48000,
      ),
    ).toMatchObject({ reason: "edit-audio-trims-tail" });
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
