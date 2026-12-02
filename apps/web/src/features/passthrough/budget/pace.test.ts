import { describe, expect, it } from "vitest";
import type { SegRow } from "../segment/segtable";
import { estimateEntry } from "../sync/entry-select";
import {
  aheadTarget,
  indexBitrate,
  PACE,
  paceFactor,
  slotBitrate,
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

describe("catch-up factor f (user decision 2026-12-02)", () => {
  it("targets min(10 s, LEAD_S)", () => {
    // 40 Mbps：LEAD_S = 80 MiB × 8 / 40M ≈ 16.8 → 10 秒；100 Mbps：≈ 6.7 秒。
    expect(aheadTarget(40 * M)).toBe(10);
    expect(aheadTarget(100 * M)).toBeCloseTo(
      (80 * 1024 * 1024 * 8) / (100 * M),
    );
    expect(aheadTarget(0)).toBe(10);
  });

  it("enters 1.05× while the reported ahead is below the target and exits to 1.0× once it is back", () => {
    const target = aheadTarget(40 * M);
    // 還沒有 status（新 epoch）：追趕。
    expect(paceFactor(undefined, target)).toBe(PACE.catchup);
    expect(paceFactor(null, target)).toBe(PACE.catchup);
    const trace = [3.42, 6, 9.99, 10, 12, 9.5, 10.2].map((ahead) =>
      paceFactor(ahead, target),
    );
    expect(trace).toEqual([1.05, 1.05, 1.05, 1, 1, 1.05, 1]);
    expect(PACE.catchup).toBe(1.05);
    expect(PACE.steady).toBe(1);
  });
});

describe("entry choice with 1.05× catch-up (appendix C §3)", () => {
  it("still prefers an entry whose lead covers a whole segment + 0.35 s when r = 1.05 b > ρ b", () => {
    const entries = [22, 24, 26].map((time) => ({ time, duration: 2 }));
    const e = estimateEntry({
      t: 20,
      rho: 1,
      b: 40 * M,
      r: PACE.catchup * 40 * M,
      end: 100,
      kp: 20,
      kn: 22,
      nextEntries: entries,
    });
    // 22：1.05 × 2 = 2.1 秒 < 2.35，要多等 (2.35 − 2) × 20 = 7 秒；24：1.05 × 4 ≥ 2.35，4 秒就開播。
    expect(e.entry).toBe(24);
    expect(e.seconds).toBeCloseTo(4);
  });
});
