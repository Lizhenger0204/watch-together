import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../transport/p2p/test-fixtures";
import type { TimedSample } from "../timeline/types";
import type { SegRow } from "../segment/segtable";
import { failureReason, TranscodeError } from "./codec-setup";
import {
  fakeCodecs,
  stubVideoFrames,
  testSourceModel,
} from "./slot-encoder.fixtures";
import { mediaSegmentBytes } from "../fmp4/segment";
import { sourceSlotByteLimits } from "./rate-guard";
import { SlotEncoder } from "./slot-encoder";
import { slotSamples, TranscodeStore } from "./transcode-store";

// BUG-012：硬體編碼器不支援或途中出錯時改軟體；錯誤分成解碼器／編碼器，讓原因分得出來。

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

const target = {
  height: 90,
  level: "standard",
  qp: 26,
  bitrate: 1_000_000,
  maxVideoBitrate: 50_000_000,
} as const;

describe("SlotEncoder codec selection", () => {
  it("uses hardware when supported", async () => {
    const m = await testSourceModel();
    const { codecs, configured } = fakeCodecs({});
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.length).toBeGreaterThan(0);
    expect(slot.frames[0]!.key).toBe(true);
    expect(configured).toEqual(["prefer-hardware"]);
    expect(enc.acceleration).toEqual({
      decoder: "hardware",
      encoder: "hardware",
      mode: "quantizer",
      qp: 26,
    });
  });

  it("falls back to the software encoder when hardware is not supported", async () => {
    const m = await testSourceModel();
    const { codecs, configured } = fakeCodecs({
      decoderAccels: ["no-preference"],
      encoderAccels: ["prefer-software"],
    });
    const enc = new SlotEncoder(m, target, codecs);
    await enc.encode(0);
    expect(configured).toEqual(["prefer-software"]);
    expect(enc.acceleration).toEqual({
      decoder: "any",
      encoder: "software",
      mode: "quantizer",
      qp: 26,
    });
  });

  it("reopens with the software encoder when hardware fails mid-way", async () => {
    const m = await testSourceModel();
    const { codecs, configured } = fakeCodecs({
      encoderAccels: ["prefer-hardware", "prefer-software"],
      encoderFailsAt: "prefer-hardware",
    });
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.length).toBeGreaterThan(0);
    // 硬體 quantizer → 硬體 variable 都失敗後改軟體。
    expect(configured).toEqual([
      "prefer-hardware",
      "prefer-hardware",
      "prefer-software",
    ]);
    expect(enc.acceleration.encoder).toBe("software");
    expect(enc.config?.codec).toBe("avc1.640028-prefer-software");
  });

  it("reports an encoder failure when no candidate is left", async () => {
    const m = await testSourceModel();
    const { codecs } = fakeCodecs({ encoderFailsAt: "prefer-hardware" });
    const enc = new SlotEncoder(m, target, codecs);
    const error = await enc.encode(0).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TranscodeError);
    expect((error as TranscodeError).kind).toBe("encoder");
  });

  it("classifies unsupported decoder and encoder settings", async () => {
    const m = await testSourceModel();
    const noDecoder = new SlotEncoder(
      m,
      target,
      fakeCodecs({ decoderAccels: [] }).codecs,
    );
    await expect(noDecoder.encode(0)).rejects.toMatchObject({
      kind: "decoder",
    });
    const noEncoder = new SlotEncoder(
      m,
      target,
      fakeCodecs({ encoderAccels: [] }).codecs,
    );
    await expect(noEncoder.encode(0)).rejects.toMatchObject({
      kind: "encoder",
    });
  });
});

describe("SlotEncoder 畫質等級（T-151）", () => {
  it("每格帶畫質等級的 QP，quantizer 設定不帶 bitrate", async () => {
    const m = await testSourceModel();
    const { codecs, configs, quantizers } = fakeCodecs({});
    const enc = new SlotEncoder(m, target, codecs);
    await enc.encode(0);
    expect(configs[0]).toMatchObject({
      bitrateMode: "quantizer",
      hardwareAcceleration: "prefer-hardware",
    });
    expect(configs[0]!.bitrate).toBeUndefined();
    expect(quantizers.length).toBeGreaterThan(0);
    expect(quantizers.every((q) => q === 26)).toBe(true);
  });

  it("硬體不支援 quantizer 時用硬體 variable，目標為等級位元率與安全上限的較小者", async () => {
    const m = await testSourceModel();
    const { codecs, configs, quantizers } = fakeCodecs({
      encoderAccels: ["prefer-hardware", "prefer-software"],
      encoderModes: ["variable"],
    });
    const enc = new SlotEncoder(
      m,
      { ...target, bitrate: 8_000_000, maxVideoBitrate: 5_000_000 },
      codecs,
    );
    await enc.encode(0);
    expect(configs[0]).toMatchObject({
      bitrateMode: "variable",
      bitrate: 5_000_000,
      hardwareAcceleration: "prefer-hardware",
    });
    expect(quantizers.every((q) => q === null)).toBe(true);
    expect(enc.acceleration).toMatchObject({ mode: "variable", qp: null });
  });

  it("單段超過 4 MiB 時調高 QP 重轉，之後的段沿用較高 QP", async () => {
    const m = await testSourceModel();
    const { codecs, quantizers } = fakeCodecs({
      // QP 26 時每格 400 KB（一段 > 4 MiB），QP 30 起每格 20 KB。
      chunkBytes: (qp) => ((qp ?? 0) < 30 ? 400_000 : 20_000),
    });
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    const bytes = slot.frames.reduce((s, f) => s + f.data.byteLength, 0);
    expect(bytes).toBeLessThan(4 * 1024 * 1024);
    expect(quantizers).toContain(30);
    expect(enc.acceleration.qp).toBe(30);
  });

  it("QP 調到上限仍超過 4 MiB 時回報 segment-too-large", async () => {
    const m = await testSourceModel();
    const { codecs } = fakeCodecs({ chunkBytes: () => 400_000 });
    const enc = new SlotEncoder(m, target, codecs);
    await expect(enc.encode(0)).rejects.toMatchObject({
      kind: "error",
      code: "segment-too-large",
    });
  });

  it("最近幾段平均超過安全上限時調高 QP，回落後逐步回到目標 QP", async () => {
    const m = await testSourceModel();
    let big = true;
    const { codecs } = fakeCodecs({ chunkBytes: () => (big ? 20_000 : 200) });
    // 每格 20 KB、約 30 fps ≈ 4.8 Mbps，安全上限 2 Mbps。
    const enc = new SlotEncoder(
      m,
      { ...target, maxVideoBitrate: 2_000_000 },
      codecs,
    );
    await enc.encode(0);
    expect(enc.acceleration.qp).toBe(28);
    big = false;
    for (let i = 1; i <= 3; i++) await enc.encode(i);
    expect(enc.acceleration.qp).toBe(27);
  });

  // T-154：等級上限（原片 × 百分比）的片段預算。測試片約 120 kbps 影像、每段 2 秒 60 格、原始約 30 KB。
  // levelVideoCap 120 kbps ⇒ 全片 450 KB，依原始大小分配，每段約 30 KB。
  const budgeted = { ...target, levelVideoCap: 120_000 };

  it("T-154：超過片段預算時調高 QP 重轉，送出的段不超過預算", async () => {
    const m = await testSourceModel();
    const { codecs, quantizers } = fakeCodecs({
      // QP 26 時每格 1000 B（一段約 60 KB，約 2 倍預算），QP 32 起每格 200 B。
      chunkBytes: (qp) => ((qp ?? 0) < 32 ? 1000 : 200),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const limits = sourceSlotByteLimits(m, budgeted.levelVideoCap);
    let total = 0;
    for (let i = 0; i < 4; i++) {
      const slot = await enc.encode(i);
      const payload = slot.frames.reduce((s, f) => s + f.data.byteLength, 0);
      const bytes = mediaSegmentBytes(slot.frames.length, payload);
      expect(bytes).toBeLessThanOrEqual(limits[i]!);
      total += bytes;
    }
    expect(total).toBeLessThanOrEqual(
      limits.slice(0, 4).reduce((a, b) => a + b),
    );
    expect(Math.max(...quantizers.map((q) => q ?? 0))).toBeGreaterThanOrEqual(
      32,
    );
  });

  it("T-154：片段預算用量仍 ≥ 75% 時不把 QP 調回（避免每幾段就重轉）", async () => {
    const m = await testSourceModel();
    const { codecs } = fakeCodecs({
      // 重轉後每格 400 B ⇒ 一段約 25 KB，約用掉預算的 8 成。
      chunkBytes: (qp) => ((qp ?? 0) < 32 ? 1000 : 400),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    await enc.encode(0);
    const raised = enc.acceleration.qp!;
    expect(raised).toBeGreaterThanOrEqual(32);
    for (let i = 1; i <= 6; i++) await enc.encode(i);
    expect(enc.acceleration.qp).toBe(raised);
  });

  it("T-154：重轉用完仍超過片段預算時接受最高 QP 的輸出，不整房退層（方案 D）", async () => {
    const m = await testSourceModel();
    const { codecs } = fakeCodecs({ chunkBytes: () => 1000 });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.length).toBeGreaterThan(0);
    // QP 已拉高，之後的段沿用，不調回（預算用量 > 75%）。
    const raised = enc.acceleration.qp!;
    expect(raised).toBeGreaterThanOrEqual(44);
    await enc.encode(1);
    expect(enc.acceleration.qp).toBeGreaterThanOrEqual(raised);
  });
});

it("硬體解碼沒有輸出時在同一段改用軟體，保留段首關鍵影格", async () => {
  const { codecs, decoderStarted } = fakeCodecs({
    decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
    decoderStalls: ["prefer-hardware"],
  });
  const encoder = new SlotEncoder(await testSourceModel(), target, codecs);
  const { frames } = await encoder.encode(0);
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames[0]?.key).toBe(true);
});

it("解碼只到段中時重試，送出完整段且計入第一次等待的耗時", async () => {
  const src = await testSourceModel();
  const { codecs, decoderStarted } = fakeCodecs({
    decoderAccels: ["prefer-hardware", "prefer-software"],
    decoderStalls: ["prefer-hardware"],
    decoderFramesBeforeStall: 1,
  });
  const encoder = new SlotEncoder(src, target, codecs);
  const { frames, elapsedMs } = await encoder.encode(0);
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
  expect(frames).toHaveLength(src.plan.video[0]!.count);
  expect(elapsedMs).toBeGreaterThanOrEqual(2000);
});

it("重試也沒有解到段尾時，不回傳部分影格", async () => {
  const { codecs } = fakeCodecs({
    decoderStalls: ["prefer-hardware"],
    decoderFramesBeforeStall: 1,
  });
  const src = await testSourceModel();
  const encoder = new SlotEncoder(src, target, codecs);
  const failed = encoder.encode(0).catch((error: unknown) => error);
  await expect(failed.then(failureReason)).resolves.toBe(
    "transcode-decoder-incomplete",
  );
  const [from, to] = src.plan.rows[0]!;
  await expect(failed).resolves.toMatchObject({
    slot: { index: 0, received: 1, from, to, completion: "timeout" },
  });
});

it("重開解碼器後仍沒有輸出時回報專用原因", async () => {
  const { codecs, decoderStarted } = fakeCodecs({
    decoderStalls: ["prefer-hardware"],
  });
  const encoder = new SlotEncoder(await testSourceModel(), target, codecs);
  await expect(encoder.encode(0).catch(failureReason)).resolves.toBe(
    "transcode-decoder-no-output",
  );
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-hardware"]);
});

it("解碼表面少於單段影格時，仍可轉完整段、續段及片尾", async () => {
  const src = await testSourceModel();
  const pts = [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100];
  src.video = {
    ...src.video,
    timescale: 1000,
    samples: pts.map((tick, i) => ({
      pts: tick,
      dts: tick,
      duration: 100,
      key: i === 0,
      size: 1,
    })),
    readSlice: async (_first, count) =>
      Array.from({ length: count }, () => Uint8Array.of(1)),
  };
  src.plan = {
    rows: [
      [0, 0.4, 1],
      [0.4, 0.8, 0],
      [0.8, 1.2, 2],
    ],
    video: [0, 4, 8].map((first) => ({ first, count: 4, bytes: 4 })),
    audio: null,
  };
  const { codecs } = fakeCodecs({ decoderSurfaceLimit: 2 });
  const encoder = new SlotEncoder(src, { ...target, maxFramerate: 5 }, codecs);
  for (let slot = 0; slot < 3; slot++) {
    const { frames } = await encoder.encode(slot);
    expect(frames.map(({ timestamp, key }) => [timestamp, key])).toEqual([
      [slot * 400_000, true],
      [slot * 400_000 + 200_000, false],
    ]);
  }
  encoder.close();
});

it("開頭完整，播到中段或片尾漏格時仍可轉碼，並保留片段時間軸", async () => {
  const src = await testSourceModel();
  const pts = Array.from({ length: 24 }, (_, i) => i * 500);
  src.video = {
    ...src.video,
    timescale: 1000,
    samples: pts.map((tick, i) => ({
      pts: tick,
      dts: tick,
      duration: 500,
      key: i % 4 === 0,
      size: 1,
    })),
    readSlice: async (_first, count) =>
      Array.from({ length: count }, () => Uint8Array.of(1)),
  };
  src.plan = {
    rows: Array.from({ length: 6 }, (_, i) => [i * 2, (i + 1) * 2, 1]),
    video: Array.from({ length: 6 }, (_, i) => ({
      first: i * 4,
      count: 4,
      bytes: 4,
    })),
    audio: null,
  };
  const missed = new Set([
    6_000_000, 7_000_000, 10_500_000, 11_000_000, 11_500_000,
  ]);
  const { codecs, decoderStarted } = fakeCodecs({
    decoderDrops: (timestamp) => missed.has(timestamp),
  });
  const settings = { ...target, maxFramerate: 1.5 };
  const encoder = new SlotEncoder(src, settings, codecs);
  let now = 0;
  const store = new TranscodeStore(
    src,
    settings,
    null,
    () => (now += 100),
    encoder,
  );
  try {
    expect(await store.trial()).toBeGreaterThan(1.2);
    const middle = await encoder.encode(3);
    expect(middle.frames.map((frame) => [frame.timestamp, frame.key])).toEqual([
      [6_000_000, true],
      [7_500_000, false],
    ]);
    expect(
      slotSamples(middle, 6, 8).map(({ dts, duration }) => [dts, duration]),
    ).toEqual([
      [540_000, 135_000],
      [675_000, 45_000],
    ]);
    expect((await encoder.encode(4)).frames[0]?.timestamp).toBe(8_000_000);
    const tail = await encoder.encode(5);
    expect(slotSamples(tail, 10, 12)).toMatchObject([
      { dts: 900_000, duration: 180_000, key: true },
    ]);
    expect(decoderStarted).toEqual(["prefer-hardware"]);
  } finally {
    store.close();
  }
});

it("越過整段零輸出時立刻重試，仍無輸出則回報該段", async () => {
  const src = await testSourceModel();
  const [from, to] = src.plan.rows[1]!;
  const { codecs, decoderStarted } = fakeCodecs({
    decoderDrops: (timestamp) =>
      timestamp >= from * 1e6 && timestamp < to * 1e6,
  });
  const encoder = new SlotEncoder(src, target, codecs);
  try {
    await encoder.encode(0);
    await expect(encoder.encode(1)).rejects.toMatchObject({
      kind: "decoder-no-output",
      slot: { index: 1, received: 0, from, to, completion: "boundary" },
    });
    expect(decoderStarted).toEqual(["prefer-hardware", "prefer-hardware"]);
  } finally {
    encoder.close();
  }
});

it("重複 PTS 及落在同一封裝刻度的影格不會產生重疊樣本", async () => {
  const src = await testSourceModel();
  const pts = [0, 200_000, 200_000, 200_001, 399_999, 400_000];
  src.video = {
    ...src.video,
    timescale: 1_000_000,
    samples: pts.map((timestamp, i) => ({
      pts: timestamp,
      dts: i * 100_000,
      duration: 100_000,
      key: i === 0 || i === 5,
      size: 1,
    })),
    readSlice: async (_first, count) =>
      Array.from({ length: count }, () => Uint8Array.of(1)),
  };
  src.plan = {
    rows: [
      [0, 0.4, 1],
      [0.4, 0.5, 3],
    ],
    video: [
      { first: 0, count: 5, bytes: 5 },
      { first: 5, count: 1, bytes: 1 },
    ],
    audio: null,
  };
  const encoder = new SlotEncoder(src, target, fakeCodecs({}).codecs);
  try {
    const first = await encoder.encode(0);
    expect(slotSamples(first, 0, 0.4)).toMatchObject([
      { dts: 0, duration: 18_000, key: true },
      { dts: 18_000, duration: 18_000, key: false },
    ]);
    const second = await encoder.encode(1);
    expect(slotSamples(second, 0.4, 0.5)).toMatchObject([
      { dts: 36_000, duration: 9_000, key: true },
    ]);
  } finally {
    encoder.close();
  }
});

it.each(["decode", "encode"] as const)(
  "在 %s 支援探測期間取消，完成後不開啟編解碼器",
  async (phase) => {
    const gate = deferred<void>();
    const { codecs, decoderStarted, configured } = fakeCodecs({
      probing: { phase, gate: gate.promise },
    });
    const probe = vi.spyOn(
      phase === "decode" ? codecs.VideoDecoder : codecs.VideoEncoder,
      "isConfigSupported",
    );
    const encoder = new SlotEncoder(await testSourceModel(), target, codecs);
    const result = encoder.encode(0);
    const rejected = expect(result).rejects.toThrow("transcode-closed");
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    encoder.close();
    gate.resolve();
    await rejected;
    expect(decoderStarted).toEqual([]);
    expect(configured).toEqual([]);
  },
);

it.each([[[61, 61, 61, 61]], [[24, 87, 45, 60, 1]]])(
  "60 降 24 FPS 時依整條時間軸分配 %j 段的影格，仍保留每段首格",
  async (sizes) => {
    const src = await testSourceModel();
    const slides = [];
    const rows: SegRow[] = [];
    const samples: TimedSample[] = [];
    for (const count of sizes) {
      const first = samples.length;
      slides.push({ first, count, bytes: count });
      rows.push([first / 60, (first + count) / 60, 1]);
      for (let n = 0; n < count; n++) {
        const tick = (first + n) * 1000;
        samples.push({
          pts: tick,
          dts: tick,
          duration: 1000,
          size: 1,
          key: n === 0,
        });
      }
    }
    src.video = {
      ...src.video,
      timescale: 60_000,
      samples,
      readSlice: async (_first, count) =>
        Array.from({ length: count }, () => Uint8Array.of(1)),
    };
    src.plan = { ...src.plan, rows, video: slides };
    const encoder = new SlotEncoder(
      src,
      { ...target, maxFramerate: 24 },
      fakeCodecs({}).codecs,
    );
    let frames = 0;
    for (let slot = 0; slot < sizes.length; slot++) {
      const length = Math.floor(rows[slot]![1] * 24);
      const output = await encoder.encode(slot);
      expect(output.frames[0]).toMatchObject({
        key: true,
        timestamp: Math.round(rows[slot]![0] * 1e6),
      });
      frames += output.frames.length;
      expect(frames).toBeLessThanOrEqual(length);
    }
    expect(frames).toBe(Math.floor(rows.at(-1)![1] * 24));
  },
);
