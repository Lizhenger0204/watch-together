import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PIECE_BYTES } from "../protocol/constants";
import { analyzeMp4, nalLengthSize } from "../timeline/analyze";
import { parseMoov, readMoov } from "../timeline/mp4-reader";
import type { TimedSample } from "../timeline/types";
import { packageSlice, pieceHashes } from "./package";
import {
  entryAfter,
  entryAtOrBefore,
  planSegments,
  SegFlag,
  segmentsOverlapping,
} from "./segtable";

const frames = (
  n: number,
  dur: number,
  size = 100,
  keyEvery = 0,
): TimedSample[] =>
  Array.from({ length: n }, (_, i) => ({
    dts: i * dur,
    pts: i * dur,
    duration: dur,
    size,
    key: keyEvery > 0 && i % keyEvery === 0,
  }));

describe("planSegments", () => {
  it("starts a segment at every entry and caps video segments at 2 seconds", () => {
    const video = frames(150, 40, 100, 75); // 25 fps, entries at 0 s and 3 s
    const plan = planSegments(
      { samples: video, timescale: 1000, entries: [0, 75] },
      null,
    );
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.plan.rows.map(([s]) => s)).toEqual([0, 2, 3, 5]);
    expect(plan.plan.rows.map(([, , f]) => f)).toEqual([
      SegFlag.entry,
      0,
      SegFlag.entry,
      SegFlag.last,
    ]);
    expect(plan.plan.rows.at(-1)![1]).toBe(6);
    expect(plan.plan.video.map((v) => v.count)).toEqual([50, 25, 50, 25]);
  });

  it("cuts on the 4 MiB packaged size and fails when one sample alone exceeds it", () => {
    const video = frames(10, 40, 1024 * 1024, 10);
    const plan = planSegments(
      { samples: video, timescale: 1000, entries: [0] },
      null,
    );
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.plan.video.map((v) => v.count)).toEqual([3, 3, 3, 1]);
    for (const v of plan.plan.video)
      expect(v.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    const huge = frames(1, 40, 4 * 1024 * 1024, 1);
    expect(
      planSegments({ samples: huge, timescale: 1000, entries: [0] }, null),
    ).toEqual({ ok: false, reason: "sample-too-large" });
  });

  it("rejects a single frame longer than 2 seconds (cannot be split)", () => {
    const video = [{ dts: 0, pts: 0, duration: 2500, size: 10, key: true }];
    expect(
      planSegments({ samples: video, timescale: 1000, entries: [0] }, null),
    ).toEqual({ ok: false, reason: "sample-too-long" });
  });

  it("drops samples before the first entry and assigns audio (incl. priming) to the matching slots", () => {
    const video = frames(100, 40, 100, 50); // entries at 0 and 2 s
    const audio = Array.from({ length: 200 }, (_, i) => ({
      dts: i * 1024 - 2048,
      pts: i * 1024 - 2048,
      duration: 1024,
      size: 10,
      key: true,
    }));
    const plan = planSegments(
      { samples: video, timescale: 1000, entries: [0, 50] },
      { samples: audio, timescale: 48000 },
    );
    if (!plan.ok) throw new Error(plan.reason);
    const slots = plan.plan.audio!;
    expect(slots).toHaveLength(2);
    expect(slots[0]!.first).toBe(0);
    // 第二段從 2 s 起：(2 × 48000 + 2048) / 1024 = 95.75 → 第 96 個 sample。
    expect(slots[1]!.first).toBe(96);
    expect(slots[0]!.count + slots[1]!.count).toBe(200);
  });

  it("finds Kp, Kn and overlapping segments", () => {
    const rows: [number, number, number][] = [
      [0, 2, 1],
      [2, 3, 0],
      [3, 5, 1],
      [5, 6, 2],
    ];
    expect(entryAtOrBefore(rows, 2.5)).toBe(0);
    expect(entryAtOrBefore(rows, 3)).toBe(2);
    expect(entryAfter(rows, 2.5)).toBe(2);
    expect(entryAfter(rows, 3)).toBeNull();
    expect(segmentsOverlapping(rows, 2.9, 3.4)).toEqual([1, 2]);
  });
});

describe("2-second presentation limit with B-frames", () => {
  it("keeps every row ≤ 2 s even when reordering stretches the presentation span (real file)", async () => {
    for (const name of [
      "h264-silent.mp4",
      "h264-aac.mp4",
      "passthrough/h264-vfr-bframes-aac.mp4",
    ]) {
      const bytes = new Uint8Array(
        readFileSync(resolve(process.cwd(), "e2e/fixtures", name)),
      );
      const tracks = parseMoov(
        await readMoov(async (s, e) => bytes.subarray(s, e), bytes.byteLength),
      );
      const v = tracks.find((t) => t.handler === "vide")!;
      const read = async (i: number) =>
        bytes.slice(
          v.samples[i]!.offset,
          v.samples[i]!.offset + v.samples[i]!.size,
        );
      const analyzed = await analyzeMp4(
        {
          codec: "avc",
          lengthSize: nalLengthSize("avc", v.entry.config!.data),
          timescale: v.timescale,
          samples: v.samples,
          sampleData: read,
          edits: v.edits,
          movieTimescale: v.movieTimescale,
        },
        null,
        v.movieTimescale,
      );
      if (!analyzed.ok) throw new Error(analyzed.reason);
      const plan = planSegments(analyzed.timeline.video, null);
      if (!plan.ok) throw new Error(plan.reason);
      for (const [a, b] of plan.plan.rows)
        expect(b - a).toBeLessThanOrEqual(2 + 1e-9);
    }
  });

  it("synthetic: 50 ms frames with a B-frame reorder across the cut", () => {
    // 解碼順序：I(0) P(100) B(50) P(200) B(150) ...，每格 50 ms，entries 只有第一格。
    const samples: TimedSample[] = [];
    for (let i = 0; i < 120; i++) {
      const pts = i === 0 ? 0 : i % 2 === 1 ? (i + 1) * 50 : (i - 1) * 50;
      samples.push({
        dts: i * 50 - 50,
        pts,
        duration: 50,
        size: 10,
        key: i === 0,
      });
    }
    const plan = planSegments({ samples, timescale: 1000, entries: [0] }, null);
    if (!plan.ok) throw new Error(plan.reason);
    for (const [a, b] of plan.plan.rows)
      expect(b - a).toBeLessThanOrEqual(2 + 1e-9);
  });

  it("cuts reordered VFR frames even when the final frame lasts exactly 2 seconds", () => {
    const samples = frames(80, 50, 10, 80);
    for (let i = 1; i < samples.length; i++)
      samples[i]!.pts += i % 2 === 1 ? 50 : -50;
    samples.push({
      dts: 4000,
      pts: 4050,
      duration: 2000,
      size: 10,
      key: false,
    });

    const plan = planSegments({ samples, timescale: 1000, entries: [0] }, null);
    if (!plan.ok) throw new Error(plan.reason);
    const { rows, video } = plan.plan;
    expect(rows.at(-1)).toEqual([4.05, 6.05, SegFlag.last]);
    let next = 0;
    for (const [i, slice] of video.entries()) {
      const [start, end] = rows[i]!;
      expect(end - start).toBeLessThanOrEqual(2 + 1e-9);
      expect(slice.first).toBe(next);
      expect(slice.count).toBeGreaterThan(0);
      next += slice.count;
    }
    expect(next).toBe(samples.length);
  });

  it("uses the CRA entry's own PTS (not earlier RASL PTS) as the entry row boundary", () => {
    // 模擬 open-GOP HEVC：IDR(0), TRAIL(40..160) | CRA(280), RASL(200), RASL(240), TRAIL(320)
    const samples: TimedSample[] = [
      { dts: 0, pts: 0, duration: 40, size: 100, key: true },
      { dts: 40, pts: 40, duration: 40, size: 100, key: false },
      { dts: 80, pts: 80, duration: 40, size: 100, key: false },
      { dts: 120, pts: 120, duration: 40, size: 100, key: false },
      { dts: 160, pts: 160, duration: 40, size: 100, key: false },
      { dts: 200, pts: 280, duration: 40, size: 100, key: true },
      { dts: 240, pts: 200, duration: 40, size: 100, key: false },
      { dts: 280, pts: 240, duration: 40, size: 100, key: false },
      { dts: 320, pts: 320, duration: 40, size: 100, key: false },
    ];
    const plan = planSegments(
      { samples, timescale: 1000, entries: [0, 5] },
      null,
    );
    if (!plan.ok) throw new Error(plan.reason);
    // 第 1 段從 CRA(sample 5, pts=280) 開始，邊界為 0.28 秒而非 RASL 的 0.20 秒。
    expect(plan.plan.rows).toEqual([
      [0, 0.28, SegFlag.entry],
      [0.28, 0.36, SegFlag.entry | SegFlag.last],
    ]);
  });
});

describe("packageSlice on a real file", () => {
  it("packages each segment deterministically with matching size and piece hashes", async () => {
    const bytes = new Uint8Array(
      readFileSync(
        resolve(
          process.cwd(),
          "e2e/fixtures/passthrough/h264-vfr-bframes-aac.mp4",
        ),
      ),
    );
    const tracks = parseMoov(
      await readMoov(async (s, e) => bytes.subarray(s, e), bytes.byteLength),
    );
    const v = tracks.find((t) => t.handler === "vide")!;
    const a = tracks.find((t) => t.handler === "soun")!;
    const read = (t: typeof v) => async (i: number) =>
      bytes.slice(
        t.samples[i]!.offset,
        t.samples[i]!.offset + t.samples[i]!.size,
      );
    const analyzed = await analyzeMp4(
      {
        codec: "avc",
        lengthSize: nalLengthSize("avc", v.entry.config!.data),
        timescale: v.timescale,
        samples: v.samples,
        sampleData: read(v),
        edits: v.edits,
        movieTimescale: v.movieTimescale,
      },
      {
        timescale: a.timescale,
        samples: a.samples,
        edits: a.edits,
        frameTicks: 1024,
      },
      v.movieTimescale,
    );
    if (!analyzed.ok) throw new Error(analyzed.reason);
    const { timeline } = analyzed;
    const plan = planSegments(timeline.video, timeline.audio);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.plan.rows.filter(([, , f]) => f & SegFlag.entry)).toHaveLength(
      3,
    );
    for (const [index, slice] of plan.plan.video.entries()) {
      const once = await packageSlice(
        index,
        slice,
        timeline.video.samples,
        timeline.video.timescale,
        timeline.offset,
        read(v),
      );
      const twice = await packageSlice(
        index,
        slice,
        timeline.video.samples,
        timeline.video.timescale,
        timeline.offset,
        read(v),
      );
      expect(once).toEqual(twice);
      expect(await pieceHashes(once, PIECE_BYTES)).toEqual(
        await pieceHashes(twice, PIECE_BYTES),
      );
    }
  });
});
