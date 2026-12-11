import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../transport/p2p/test-fixtures";
import { audioSegments } from "../host/segment-store";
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
      1,
      1.1,
    );
    expect(samples.map((s) => [s.dts, s.pts, s.duration, s.key])).toEqual([
      [90000, 90000, 3000, true],
      [93000, 93000, 3000, false],
      [96000, 96000, 3000, false],
    ]);
  });
});

async function store(
  times: number[],
  options: { gate?: () => Promise<void>; changeAt?: number } = {},
) {
  const blob = new Blob([
    readFileSync(resolve(process.cwd(), "e2e/fixtures/h264-gop2-30s-aac.mp4")),
  ]);
  const opened = await openSource(blob);
  if (!opened.ok) throw new Error(opened.reason);
  const model = opened.model;
  let clock = 0;
  let calls = 0;
  let changed = false;
  const encoded: number[] = [];
  const fake = {
    config: {
      codec: "avc1.640028",
      description: Uint8Array.of(1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0),
      width: 320,
      height: 180,
    },
    async encode(index: number): Promise<EncodedSlot> {
      encoded.push(index);
      await options.gate?.();
      if (options.changeAt === index) changed = true;
      const [start] = model.plan.rows[index]!;
      clock += times[Math.min(calls++, times.length - 1)]!;
      return {
        frames: [frame(start * 1e6, true), frame(start * 1e6 + 33_333)],
        elapsedMs: times[Math.min(calls - 1, times.length - 1)]!,
      };
    },
    takeConfigChange() {
      const was = changed;
      changed = false;
      return was;
    },
    close() {},
  } as unknown as SlotEncoder;
  const s = new TranscodeStore(
    model,
    {
      height: 180,
      level: "standard",
      qp: 26,
      bitrate: 1e6,
      maxVideoBitrate: 50e6,
    },
    audioSegments(model),
    () => clock,
    fake,
  );
  return { s, model, encoded, advance: (ms: number) => (clock += ms) };
}

describe("TranscodeStore", () => {
  it("取消試轉後，遲到的影格不會寫回快取或再開始下一段", async () => {
    const gate = deferred<void>();
    const { s, encoded } = await store([500], { gate: () => gate.promise });
    const trial = s.trial();
    const rejected = expect(trial).rejects.toThrow("transcode-closed");
    expect(encoded).toEqual([0]);
    s.close();
    await rejected;
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.size(0, 0)).toBe(0);
    expect(encoded).toEqual([0]);
  });

  it("reports trial speed over at least 3 s of media and packages deterministic segments with announced sizes", async () => {
    const { s } = await store([500]); // 每段 2 s 媒體、0.5 s 轉碼 ⇒ 4 倍速
    expect(await s.trial()).toBeCloseTo(4, 5);
    expect(s.size(0, 0)).toBeGreaterThan(0);
    expect(s.size(0, 10)).toBe(0); // 還沒轉的段沒有大小
    expect(s.mime).toBe('video/mp4; codecs="avc1.640028"');
    const init = await s.init(0);
    expect(init.bytes.byteLength).toBeGreaterThan(0);
  });

  it("skips the warm-up slot and measures the trial speed on a controllable clock", async () => {
    // 第一段（暖機，含編解碼器初始化）花 30 s 不計；之後每段 2 s 媒體花 1680 ms ⇒ 約 1.19 倍。
    const { s } = await store([30_000, 1680]);
    expect(await s.trial()).toBeCloseTo(2 / 1.68, 5);
    expect(await (await store([30_000, 1666])).s.trial()).toBeGreaterThan(1.2);
  });

  it("flags too-slow transcoding after 10 s below 1.1× and asks for a new config when an announced segment must be re-encoded", async () => {
    const { s, model } = await store([2_500]); // 2 s 媒體花 2.5 s ⇒ 0.8 倍速
    const slow = vi.fn();
    s.onTooSlow = slow;
    // 試轉通過前不監控（不能蓋掉試轉結果）。
    for (let i = 0; i < 6; i++) await s.segment(0, i);
    expect(slow).not.toHaveBeenCalled();
    s.startMonitor();
    for (let i = 6; i < 12; i++) await s.segment(0, i);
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

describe("TranscodeStore queue（T-144 複審必修 1、5）", () => {
  function gated() {
    const waiters: (() => void)[] = [];
    return {
      gate: () => new Promise<void>((resolve) => waiters.push(resolve)),
      release: () => waiters.shift()?.(),
      get waiting() {
        return waiters.length;
      },
    };
  }

  it("returns cached init and segments without waiting behind queued prefetches", async () => {
    const g = gated();
    const { s } = await store([100], { gate: g.gate });
    const first = s.segment(0, 0);
    await vi.waitFor(() => expect(g.waiting).toBe(1));
    g.release();
    await first;
    await s.init(0);
    // 排一串預轉，第一個卡在轉碼中。
    for (let i = 1; i <= 6; i++) void s.segment(0, i, { prefetch: true });
    await vi.waitFor(() => expect(g.waiting).toBe(1));
    let resolved = false;
    void Promise.all([s.segment(0, 0), s.init(0)]).then(
      () => (resolved = true),
    );
    await vi.waitFor(() => expect(resolved).toBe(true));
    while (g.waiting > 0) g.release();
  });

  it("encodes a real request before queued prefetches and only once per index", async () => {
    const g = gated();
    const { s, encoded } = await store([100], { gate: g.gate });
    void s.segment(0, 1, { prefetch: true });
    void s.segment(0, 2, { prefetch: true });
    void s.segment(0, 3, { prefetch: true });
    await vi.waitFor(() => expect(g.waiting).toBe(1));
    const urgent = s.segment(0, 9);
    const again = s.segment(0, 9);
    expect(again).toBe(urgent);
    for (let n = 0; n < 4; n++) {
      await vi.waitFor(() => expect(g.waiting).toBe(1));
      g.release();
    }
    await urgent;
    // 第 1 段已在轉碼中；之後實際請求的 9 先於還在排隊的預轉 2、3。
    expect(encoded.slice(0, 2)).toEqual([1, 9]);
    expect(new Set(encoded).size).toBe(encoded.length);
  });

  it("nacks an evicted announced segment by asking for a new config", async () => {
    const { s } = await store([100]);
    await s.segment(0, 0);
    const regen = vi.fn();
    s.onRegenerate = regen;
    expect(s.lost(0, 0)).toBe(false); // 還在快取
    (s as unknown as { cache: Map<number, unknown> }).cache.clear();
    expect(s.lost(0, 0)).toBe(true);
    expect(regen).toHaveBeenCalledTimes(1);
    expect(s.lost(0, 5)).toBe(false); // 沒公布過的段照一般流程
  });

  it("starts a new config and drops the old init when the encoder output config changes", async () => {
    const { s } = await store([100], { changeAt: 2 });
    await s.segment(0, 0);
    const init = await s.init(0);
    const regen = vi.fn();
    s.onRegenerate = regen;
    await s.segment(0, 1);
    expect(regen).not.toHaveBeenCalled();
    await s.segment(0, 2);
    expect(regen).toHaveBeenCalledTimes(1);
    expect(s.size(0, 0)).toBe(0); // 舊 config 的段不再沿用
    expect(await s.init(0)).not.toBe(init);
  });

  it("moves queued prefetches behind a new seek entry (cold seek)", async () => {
    const g = gated();
    const { s, encoded } = await store([100], { gate: g.gate });
    void s.segment(0, 1); // 收看端正在看第 1 段
    await vi.waitFor(() => expect(g.waiting).toBe(1));
    for (let i = 2; i <= 11; i++) void s.segment(0, i, { prefetch: true });
    // 跳轉：新 epoch 的入口 14 先公布（也是預轉），收看端還沒送 req。
    s.focus(14);
    const entry = s.segment(0, 14, { prefetch: true });
    for (let n = 0; n < 2; n++) {
      await vi.waitFor(() => expect(g.waiting).toBe(1));
      g.release();
    }
    await entry;
    expect(encoded.slice(0, 2)).toEqual([1, 14]);
    while (g.waiting > 0) g.release();
  });

  it("reports measured video bitrate and actual total bitrate after encoding segments (T-151)", async () => {
    const { s } = await store([100]);
    let reported = 0;
    s.onBitrate = () => reported++;
    expect(s.measuredVideoBitrate).toBeNull();
    expect(s.actualBitrate).toBeNull();
    await s.segment(0, 0);
    expect(s.measuredVideoBitrate).toBeGreaterThan(0);
    // 影音合計（含原音軌）不小於只算影像。
    expect(s.actualBitrate!).toBeGreaterThanOrEqual(s.measuredVideoBitrate!);
    expect(reported).toBe(1);
  });
});
