import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SegmentStore } from "../host/segment-store";
import { openSource } from "../host/source-model";
import type { EncodedSlot, SlotEncoder } from "./slot-encoder";
import { slotSamples, TRANSCODE, TranscodeStore } from "./transcode-store";

const frame = (us: number, key = false) => ({
  timestamp: us,
  duration: 33_333,
  key,
  data: Uint8Array.of(1, 2),
});

describe("slotSamples", () => {
  it("uses DTS = PTS at 90 kHz, durations from neighbours, last frame padded to the slot end", () => {
    const samples = slotSamples(
      {
        frames: [frame(1_000_000, true), frame(1_033_333), frame(1_066_667)],
        elapsedMs: 1,
      },
      1.1,
    );
    expect(samples.map((s) => [s.dts, s.pts, s.duration, s.key])).toEqual([
      [90000, 90000, 3000, true],
      [93000, 93000, 3000, false],
      [96000, 96000, 3000, false],
    ]);
  });
});

async function store(times: number[]) {
  const blob = new Blob([
    readFileSync(resolve(process.cwd(), "e2e/fixtures/h264-gop2-30s-aac.mp4")),
  ]);
  const opened = await openSource(blob);
  if (!opened.ok) throw new Error(opened.reason);
  const model = opened.model;
  let clock = 0;
  let calls = 0;
  const fake = {
    config: {
      codec: "avc1.640028",
      description: Uint8Array.of(1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0),
      width: 320,
      height: 180,
    },
    async encode(index: number): Promise<EncodedSlot> {
      const [start] = model.plan.rows[index]!;
      clock += times[Math.min(calls++, times.length - 1)]!;
      return {
        frames: [frame(start * 1e6, true), frame(start * 1e6 + 33_333)],
        elapsedMs: times[Math.min(calls - 1, times.length - 1)]!,
      };
    },
    close() {},
  } as unknown as SlotEncoder;
  const s = new TranscodeStore(
    model,
    { height: 180, bitrate: 1e6 },
    new SegmentStore(model),
    () => clock,
    fake,
  );
  return { s, model, advance: (ms: number) => (clock += ms) };
}

describe("TranscodeStore", () => {
  it("reports trial speed over at least 3 s of media and packages deterministic segments with announced sizes", async () => {
    const { s } = await store([500]); // 每段 2 s 媒體、0.5 s 轉碼 ⇒ 4 倍速
    expect(await s.trial()).toBeCloseTo(4, 5);
    expect(s.size(0, 0)).toBeGreaterThan(0);
    expect(s.size(0, 10)).toBe(0); // 還沒轉的段沒有大小
    expect(s.mime).toBe('video/mp4; codecs="avc1.640028"');
    const init = await s.init(0);
    expect(init.bytes.byteLength).toBeGreaterThan(0);
  });

  it("flags too-slow transcoding after 10 s below 1.1× and asks for a new config when an announced segment must be re-encoded", async () => {
    const { s, model } = await store([2_500]); // 2 s 媒體花 2.5 s ⇒ 0.8 倍速
    const slow = vi.fn();
    s.onTooSlow = slow;
    for (let i = 0; i < 6; i++) await s.segment(0, i);
    expect(slow).toHaveBeenCalled();
    const regen = vi.fn();
    s.onRegenerate = regen;
    // 強迫清出快取後再要第 0 段。
    (s as unknown as { cache: Map<number, unknown> }).cache.clear();
    await s.segment(0, 0);
    expect(regen).toHaveBeenCalledTimes(1);
    expect(model.plan.rows.length).toBeGreaterThan(6);
    expect(TRANSCODE.runSpeed).toBe(1.1);
  });
});
