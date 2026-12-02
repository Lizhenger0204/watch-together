import { describe, expect, it } from "vitest";
import type { SegRow } from "../segment/segtable";
import { estimateEntry } from "../sync/entry-select";
import {
  aheadHigh,
  aheadLow,
  fitsMinimumStartBuffer,
  indexBitrate,
  PACE,
  paceMode,
  type PaceMode,
  slotBitrate,
  startBufferSeconds,
} from "./pace";

const M = 1_000_000;

describe("slot local bitrate b_k (appendix C §4 condition 1)", () => {
  it("sums every selected track of the slot and divides by the slot length", () => {
    // 2 秒、影像 9.5 MB＋音訊 0.1 MB → 38.4 Mbps（附錄 C §4 的例子）。
    expect(slotBitrate([10, 12, 0], [9_500_000, 100_000], 40 * M)).toBeCloseTo(
      38.4 * M,
    );
    // 動作段：1 秒 12.5 MB → 100 Mbps；平靜段：2 秒 2.5 MB → 10 Mbps。
    expect(slotBitrate([0, 1, 0], [12_500_000, 0], 40 * M)).toBeCloseTo(
      100 * M,
    );
    expect(slotBitrate([0, 2, 0], [2_500_000], 40 * M)).toBeCloseTo(10 * M);
  });

  it("treats an empty audio slot as 0 bytes, but falls back to the average b when video size is unknown", () => {
    expect(slotBitrate([0, 2, 0], [5_000_000, 0], 40 * M)).toBeCloseTo(20 * M);
    // 第二層的影像段還沒轉出（大小 0 或未知）、時段長 ≤ 0、找不到時段：用平均位元率。
    expect(slotBitrate([0, 2, 0], [0, 100_000], 8 * M)).toBe(8 * M);
    expect(slotBitrate([0, 2, 0], [undefined, 100_000], 8 * M)).toBe(8 * M);
    expect(slotBitrate([3, 3, 0], [5_000_000], 8 * M)).toBe(8 * M);
    expect(slotBitrate(undefined, [5_000_000], 8 * M)).toBe(8 * M);
  });

  it("looks sizes up per track and uses the average b for INIT", () => {
    const rows: SegRow[] = [
      [0, 2, 1],
      [2, 3, 0],
    ];
    const sizes: Record<string, number> = {
      "0:0": 4_000_000,
      "1:0": 100_000,
      "0:1": 3_000_000,
      "1:1": 50_000,
    };
    const size = (track: 0 | 1, index: number) => sizes[`${track}:${index}`];
    expect(indexBitrate(rows, 0, [0, 1], size, 40 * M)).toBeCloseTo(16.4 * M);
    expect(indexBitrate(rows, 1, [0, 1], size, 40 * M)).toBeCloseTo(24.4 * M);
    // 無聲片只算影像。
    expect(indexBitrate(rows, 1, [0], size, 40 * M)).toBeCloseTo(24 * M);
    expect(indexBitrate(rows, null, [0, 1], size, 40 * M)).toBe(40 * M);
  });
});

describe("double watermark (user decision 2026-12-02)", () => {
  it("uses low = min(10 s, LEAD_S) and high = LEAD_S", () => {
    // 40 Mbps：LEAD_S = 80 MiB × 8 / 40M ≈ 16.8；100 Mbps：≈ 6.7，下限跟著降到 6.7。
    const lead40 = (80 * 1024 * 1024 * 8) / (40 * M);
    expect(aheadHigh(40 * M)).toBeCloseTo(lead40);
    expect(aheadLow(40 * M)).toBe(10);
    // quota 把 LEAD_BYTES 減半（40 MiB → ~8.4 秒）：下限跟著縮到 ~8.4 秒，不會永遠卡在快速補。
    const leadHalf = (40 * 1024 * 1024 * 8) / (40 * M);
    expect(aheadHigh(40 * M, 40 * 1024 * 1024)).toBeCloseTo(leadHalf);
    expect(aheadLow(40 * M, 40 * 1024 * 1024)).toBeCloseTo(leadHalf);
    expect(aheadLow(100 * M)).toBeCloseTo(aheadHigh(100 * M));
    expect(aheadHigh(0)).toBe(20);
  });

  it("fills below low, leaves fill only at low + 1 s, sends 1.0× in between, and pauses at high", () => {
    const low = 10;
    const high = 16.8;
    let mode: PaceMode = "fill";
    const trace = [undefined, 2, 9.9, 10.5, 11, 12, 16.8, 20, 16, 9.5].map(
      (ahead) => (mode = paceMode(ahead, mode, low, high)),
    );
    expect(trace).toEqual([
      "fill", // 還沒有 status
      "fill",
      "fill",
      "fill", // 10.5 < 11：還在快速補（避免來回切換）
      "steady",
      "steady",
      "pause", // 到上限：暫停送
      "pause",
      "steady", // 收看端播掉一些
      "fill",
    ]);
    // 從 steady 往下掉到下限以上：仍是 steady。
    expect(paceMode(10.2, "steady", low, high)).toBe("steady");
  });

  it("never sticks in fill when low = high (very high bitrate)", () => {
    expect(paceMode(6.7, "fill", 6.7, 6.7)).toBe("pause");
    expect(paceMode(6.6, "pause", 6.7, 6.7)).toBe("fill");
  });
});

it("starts with 4 s by default and scales to the local rate after a quota reduction", () => {
  const bytes = 20 * 1024 * 1024;
  expect(startBufferSeconds(78 * M)).toBe(4);
  expect(startBufferSeconds(40 * M, bytes)).toBeCloseTo(3.77);
  expect(startBufferSeconds(78 * M, bytes)).toBeCloseTo(1.94);
  expect(startBufferSeconds(180 * M, bytes)).toBe(1);
  expect(fitsMinimumStartBuffer(180 * M, bytes, 1)).toBe(true);
  expect(fitsMinimumStartBuffer(210 * M, bytes, 1)).toBe(false);
  expect(fitsMinimumStartBuffer(210 * M, bytes, 0.9)).toBe(true);
});

describe("entry choice with the 4 s start threshold (appendix C §3)", () => {
  it("uses X = 4 s and still prefers a future entry when fast fill r > ρ b", () => {
    const entries = [22, 24, 26].map((time) => ({ time, duration: 2 }));
    const e = estimateEntry({
      t: 20,
      rho: 1,
      b: 40 * M,
      r: 70 * M,
      end: 100,
      kp: 20,
      kn: 22,
      nextEntries: entries,
    });
    // 22：70/40 × 2 = 3.5 < 4，要多等 (4 − 2) × 40/30 ≈ 2.67 秒（共 > 2 秒）；
    // 24：70/40 × 4 = 7 ≥ 4，4 秒；Kp = 20：(0 + 4) × 40/30 ≈ 5.33 秒。取 22。
    expect(e.entry).toBe(22);
    expect(e.seconds).toBeCloseTo(8 / 3);
    expect(PACE.startS).toBe(4);
  });
});
