import { describe, expect, it } from "vitest";
import { estimateEntry } from "../sync/entry-select";
import { allocateBudget, type BudgetInput } from "./allocate";

const M = 1_000_000;

describe("estimateEntry (appendix C §3)", () => {
  it("case 2 example: Kn − t = 0.1, r = 1.1b, ρ = 1, X = 1 ⇒ Tn = 9", () => {
    const e = estimateEntry({
      startS: 1,
      t: 10,
      rho: 1,
      b: 40 * M,
      r: 44 * M,
      end: 100,
      kp: 5,
      kn: 10.1,
    });
    expect(e.tn).toBeCloseTo(9, 9);
    expect(e.tp).toBeCloseTo(60, 9); // (5 + 1) × 40 / 4
    expect(e.entry).toBe(10.1);
  });

  it("case 3: r ≤ ρb and not enough by Kn ⇒ Tn = ∞; case 1: r = ρb and Kn − t = X ⇒ Tn = d", () => {
    expect(
      estimateEntry({
        startS: 1,
        t: 10,
        rho: 1,
        b: 2,
        r: 1,
        end: 100,
        kp: null,
        kn: 11.5,
      }).tn,
    ).toBe(Infinity);
    expect(
      estimateEntry({
        startS: 1,
        t: 10,
        rho: 1,
        b: 1,
        r: 1,
        end: 100,
        kp: null,
        kn: 11,
      }).tn,
    ).toBeCloseTo(1, 9);
  });

  it("uses only Kp when paused (ρ = 0), and X shrinks near the end", () => {
    const e = estimateEntry({
      startS: 1,
      t: 60,
      rho: 0,
      b: 1,
      r: 2,
      end: 60.5,
      kp: 58,
      kn: 60.2,
    });
    expect(e.tn).toBe(Infinity);
    expect(e.tp).toBeCloseTo(1.25, 9); // (2 + 0.5) × 1 / 2
    expect(e.entry).toBe(58);
  });

  it("degrades (entry null) when both are ∞ or > 10 s, unless the viewer is on the room-wait list", () => {
    const slow = {
      startS: 1,
      t: 100,
      rho: 0,
      b: 40 * M,
      r: 40 * M,
      end: 1000,
      kp: 80,
      kn: null,
    };
    expect(estimateEntry(slow).entry).toBeNull();
    expect(estimateEntry({ ...slow, waitExempt: true }).entry).toBe(80);
    expect(estimateEntry({ ...slow, kp: null }).entry).toBeNull();
    // r = 0（沒有量測）時估計是 ∞，名單上的人照樣選 Kp。
    expect(estimateEntry({ ...slow, r: 0, waitExempt: true })).toMatchObject({
      entry: 80,
      tp: Infinity,
    });
  });

  it("prototype case: 4K 40 Mbps at 1.25× from the previous keyframe takes ~17 s; the next entry is faster", () => {
    const e = estimateEntry({
      startS: 1,
      t: 20,
      rho: 1,
      b: 40 * M,
      r: 50 * M,
      end: 600,
      kp: 16.6,
      kn: 21,
    });
    expect(e.tp).toBeGreaterThan(17);
    expect(e.entry).toBe(21);
    expect(e.seconds).toBeLessThan(2);
  });

  it("at strict 1.0× (r = ρb), scans future entries to cover a full segment cushion and falls back to X on short clips", () => {
    const longMovie = estimateEntry({
      startS: 1,
      t: 1.2,
      rho: 1,
      b: 40 * M,
      r: 40 * M,
      end: 48,
      kp: 0,
      kn: 2,
      nextEntries: [
        { time: 2, duration: 2 },
        { time: 4, duration: 2 },
        { time: 6, duration: 2 },
      ],
    });
    // kn=2 距 t 僅 0.8s < 2.35s；選 kn=4（距 t 2.8s ≥ 2.35s），不誤降層也不會逐段緩衝見底。
    expect(longMovie.entry).toBe(4);
    expect(longMovie.seconds).toBeCloseTo(2.8, 9);

    // 短片找不到 ≥ 2.35s 的未來入口時，退回標準 X = 1s 門檻。
    const shortClip = estimateEntry({
      startS: 1,
      t: 0.2,
      rho: 1,
      b: 2 * M,
      r: 2 * M,
      end: 4,
      kp: 0,
      kn: 2,
      nextEntries: [{ time: 2, duration: 2 }],
    });
    expect(shortClip.entry).toBe(2);
    expect(shortClip.seconds).toBeCloseTo(1.8, 9);
  });
});

describe("allocateBudget (appendix C §5)", () => {
  const base: BudgetInput = {
    uploadBps: 110 * M,
    sourceBps: 40 * M,
    transcodeBps: 8.19 * M,
    liveMaxBitrate: 8 * M,
    viewers: [
      { id: "v1", candidate: 1, catchingUp: false },
      { id: "v2", candidate: 1, catchingUp: false },
      { id: "v3", candidate: 1, catchingUp: false },
    ],
  };

  it("spec example: 110 Mbps, 4K 40 Mbps × 3 ⇒ tier 1, 2, 3 and A ≈ 15.1 Mbps", () => {
    const r = allocateBudget(base);
    expect(r.budgetBps).toBeCloseTo(77 * M, 0);
    expect(r.seats.map((s) => s.tier)).toEqual([1, 2, 3]);
    expect(r.seats[0]!.reserveBps).toBeCloseTo(44 * M, 0);
    expect(r.seats[1]!.reserveBps).toBeCloseTo(9.009 * M, 0);
    expect(r.seats[2]!.reserveBps).toBeCloseTo(8.9408 * M, 0);
    expect(r.spareBps / M).toBeCloseTo(15.05, 1);
    expect(r.seats[2]!.rateBps).toBeNull();
  });

  it("full room of 7: the extra four go to tier 3, total reserve exceeds B and A = 0", () => {
    const viewers = Array.from({ length: 7 }, (_, i) => ({
      id: `v${i}`,
      candidate: 1 as const,
      catchingUp: false,
    }));
    const r = allocateBudget({ ...base, viewers });
    expect(r.seats.map((s) => s.tier)).toEqual([1, 2, 3, 3, 3, 3, 3]);
    expect(r.totalReserveBps / M).toBeCloseTo(97.7, 0);
    expect(r.spareBps).toBe(0);
  });

  it("goes straight to tier 3 when tier 2 is unavailable (before T-144) and respects candidate tiers", () => {
    const r = allocateBudget({
      ...base,
      transcodeBps: null,
      viewers: [
        { id: "v1", candidate: 1, catchingUp: false },
        { id: "v2", candidate: 1, catchingUp: false },
        { id: "v3", candidate: 2, catchingUp: false },
      ],
    });
    expect(r.seats.map((s) => s.tier)).toEqual([1, 3, 3]);
  });

  it("gives a budget ceiling (reserve + catch-up share), not a multiple of b; actual pace follows b_k", () => {
    const r = allocateBudget({
      ...base,
      uploadBps: 400 * M,
      sourceBps: 10 * M,
      viewers: [
        { id: "steady", candidate: 1, catchingUp: false },
        { id: "joining", candidate: 1, catchingUp: true },
      ],
    });
    // B = 280、預留 11 + 11 → A = 258，只分給還在追趕的人。
    const [steady, joining] = r.seats;
    expect(steady!.rateBps).toBeCloseTo(11 * M);
    expect(joining!.rateBps).toBeCloseTo(269 * M);
  });

  it("reserves R_T for a late-joining TURN viewer before placing the others (appendix H) and caps relay pace at its reserve", () => {
    const r = allocateBudget({
      ...base,
      audioBps: 0.19 * M,
      viewers: [
        { id: "v1", candidate: 1, catchingUp: false },
        { id: "v2", candidate: 1, catchingUp: false },
        { id: "turn", candidate: 1, catchingUp: false, relayed: true },
      ],
    });
    // R_T = 1.1 × 8.19 ≈ 9.0 先扣；v1 第一層 44 → 53.0；v2 第一層會到 97 > 61.6、第二層 62.0 > 61.6 → 第三層。
    expect(r.seats.map((s) => [s.id, s.tier])).toEqual([
      ["v1", 1],
      ["v2", 3],
      ["turn", 2],
    ]);
    expect(r.seats[2]!.rateBps).toBeCloseTo(1.1 * 8.19 * M, 0);
    const paced = r.seats.reduce(
      (sum, s) => sum + (s.rateBps ?? s.reserveBps),
      0,
    );
    expect(paced).toBeLessThanOrEqual(r.budgetBps + 1);
  });

  it("uses the delivered transcode bitrate for the tier-2 reserve in the ceiling", () => {
    const { seats } = allocateBudget({
      ...base,
      uploadBps: 400 * M,
      sourceBps: 0.5 * M,
      transcodeBps: 8 * M,
      viewers: [
        { id: "steady", candidate: 2, catchingUp: false },
        { id: "joining", candidate: 2, catchingUp: true },
      ],
    });
    // 預留 8.8 + 8.8、B = 280 → A = 262.4 給追趕中的人。
    expect(seats[0]!.rateBps).toBeCloseTo(8.8 * M);
    expect(seats[1]!.rateBps).toBeCloseTo(271.2 * M);
  });

  it("puts a TURN viewer on tier 3 when tier 2 is unavailable or R_T does not fit", () => {
    const viewers = [
      { id: "turn", candidate: 1 as const, catchingUp: false, relayed: true },
    ];
    expect(
      allocateBudget({ ...base, transcodeBps: null, viewers }).seats[0]!.tier,
    ).toBe(3);
    expect(
      allocateBudget({ ...base, uploadBps: 10 * M, viewers }).seats[0]!.tier,
    ).toBe(3);
  });

  it("never lets the ceilings exceed B for low-bitrate films (no 8 Mbps floor)", () => {
    const low = allocateBudget({
      ...base,
      uploadBps: 100 * M,
      sourceBps: 2 * M,
      viewers: [{ id: "a", candidate: 1, catchingUp: false }],
    });
    expect(low.seats[0]!.rateBps).toBeCloseTo(70 * M);
    const tight = allocateBudget({
      ...base,
      uploadBps: 4 * M,
      sourceBps: 2 * M,
      viewers: [{ id: "a", candidate: 1, catchingUp: true }],
    });
    expect(tight.seats[0]!.rateBps).toBeCloseTo(2.8 * M);
  });

  it("lets several fast-filling viewers split only what the others leave, never more than B in total", () => {
    const r = allocateBudget({
      ...base,
      uploadBps: 100 * M,
      sourceBps: 10 * M,
      viewers: [
        { id: "steady1", candidate: 1, catchingUp: false },
        { id: "fill1", candidate: 1, catchingUp: true },
        { id: "fill2", candidate: 1, catchingUp: true },
        { id: "steady2", candidate: 1, catchingUp: false },
      ],
    });
    // B = 70、預留 4 × 11 = 44 → A = 26，兩位快速補的人各分 13。
    expect(r.seats.map((s) => s.tier)).toEqual([1, 1, 1, 1]);
    expect(r.seats.map((s) => s.rateBps! / M)).toEqual([
      expect.closeTo(11),
      expect.closeTo(24),
      expect.closeTo(24),
      expect.closeTo(11),
    ]);
    const total = r.seats.reduce((sum, s) => sum + s.rateBps!, 0);
    expect(total).toBeLessThanOrEqual(r.budgetBps + 1);
  });
});
