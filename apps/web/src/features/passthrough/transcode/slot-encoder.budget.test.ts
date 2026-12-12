import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mediaSegmentBytes } from "../fmp4/segment";
import { sourceSlotByteLimits } from "./rate-guard";
import {
  fakeCodecs,
  stubVideoFrames,
  testSourceModel,
} from "./slot-encoder.fixtures";
import { SlotEncoder } from "./slot-encoder";

// T-154：等級上限（原片 × 百分比）的片段預算與盡力而為（passthrough-transcode.md §2）。

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

const target = {
  height: 90,
  level: "standard",
  qp: 26,
  bitrate: 1_000_000,
  maxVideoBitrate: 50_000_000,
} as const;

describe("SlotEncoder 片段預算（T-154）", () => {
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

  it("T-154：QP 51 之前一定重轉到合格，重轉次數不設上限（方案 D，使用者 2026-12-12 決定）", async () => {
    const m = await testSourceModel();
    // 每多 1 QP 縮小 3.5%：每次重轉都有效，但要到 QP 49 左右才塞得進預算（舊規則重轉 3 次就放行超支）。
    const { codecs, quantizers } = fakeCodecs({
      chunkBytes: (qp) => Math.round(1000 * 0.965 ** ((qp ?? 26) - 26)),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const limits = sourceSlotByteLimits(m, budgeted.levelVideoCap);
    const slot = await enc.encode(0);
    const payload = slot.frames.reduce((s, f) => s + f.data.byteLength, 0);
    expect(mediaSegmentBytes(slot.frames.length, payload)).toBeLessThanOrEqual(
      limits[0]!,
    );
    // 舊規則最多 3 次重轉（4 種 QP）就放行。
    expect(new Set(quantizers).size).toBeGreaterThan(4);
  });

  it("T-154：QP 51 仍超過片段預算時接受最小的輸出，不整房退層，之後的段沿用 QP 51（方案 D）", async () => {
    const m = await testSourceModel();
    // 每次重轉縮小約 15%（仍有效），但到 QP 51 都塞不進每段約 30 KB 的預算。
    const { codecs } = fakeCodecs({
      chunkBytes: (qp) =>
        (qp ?? 0) < 32
          ? 1000
          : (qp ?? 0) < 38
            ? 850
            : (qp ?? 0) < 44
              ? 720
              : 610,
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.every((f) => f.data.byteLength === 610)).toBe(true);
    expect(enc.acceleration.qp).toBe(51);
    await enc.encode(1);
    expect(enc.acceleration.qp).toBe(51);
  });

  it("T-154：重轉後大小沒有明顯變小就直接跳到 QP 51，之後的段在 QP 51 一次就收（免拖慢試轉）", async () => {
    const m = await testSourceModel();
    // 大小幾乎不隨 QP 改變（每格固定開銷占大半，如極低位元率的 4K 測試片）。
    const { codecs, quantizers } = fakeCodecs({
      chunkBytes: (qp) => 1000 - (qp ?? 0),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const first = await enc.encode(0);
    // 第一段：原 QP、調高一步（沒有變小）、直接跳到 51，共三次。
    expect(quantizers.length).toBe(first.frames.length * 3);
    expect(quantizers.at(-1)).toBe(51);
    for (let i = 1; i <= 3; i++) {
      const before = quantizers.length;
      const slot = await enc.encode(i);
      expect(quantizers.length - before).toBe(slot.frames.length);
    }
    expect(enc.acceleration.qp).toBe(51);
  });

  it("T-154：放棄重轉時改送各次嘗試中最小的輸出（QP 較高不一定較小）", async () => {
    const m = await testSourceModel();
    // QP 26 → 1000 B／格，32 → 800（有效縮小），37 → 800（沒有變小，跳到 51）→ 900。
    const { codecs } = fakeCodecs({
      chunkBytes: (qp) => ((qp ?? 0) < 32 ? 1000 : (qp ?? 0) < 51 ? 800 : 900),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.every((f) => f.data.byteLength === 800)).toBe(true);
    expect(enc.acceleration.qp).toBe(51);
  });

  it("T-154：QP 已拉高後內容變複雜的段仍在 QP 51 內重轉進預算", async () => {
    const m = await testSourceModel();
    let complex = false;
    const { codecs } = fakeCodecs({
      // 靜態段：大小幾乎不隨 QP 變；複雜段：QP 26 約 4 倍預算，QP 40 起可壓進預算。
      chunkBytes: (qp) =>
        complex ? ((qp ?? 0) < 40 ? 2000 : 300) : 450 - (qp ?? 0),
    });
    const enc = new SlotEncoder(m, budgeted, codecs);
    await enc.encode(0);
    complex = true;
    const hard = await enc.encode(1);
    expect(hard.frames.every((f) => f.data.byteLength === 300)).toBe(true);
  });
});
