import { describe, expect, it } from "vitest";
import { MiB } from "../protocol/constants";
import type { SegRow } from "../segment/segtable";
import {
  hostServeCheck,
  planRequests,
  type PlanInput,
  type SegmentHolding,
  type TrackId,
} from "./plan";

const rows: SegRow[] = Array.from({ length: 30 }, (_, i) => [
  i * 2,
  i * 2 + 2,
  i % 2 === 0 ? 1 : 0,
]);

function input(
  over: Partial<PlanInput> = {},
  held: Record<string, SegmentHolding> = {},
): PlanInput {
  return {
    rows,
    tracks: [0, 1],
    size: (track) => (track === 0 ? 2 * MiB : 64 * 1024),
    holding: (track: TrackId, index: number) =>
      held[`${track}:${index}`] ?? "none",
    initPending: {
      0: { bytes: 0, requested: false },
      1: { bytes: 0, requested: false },
    },
    nextToAppend: { 0: 0, 1: 0 },
    entryIndex: 0,
    reservedBytes: 0,
    receivedUnappendedBytes: 0,
    aheadBytes: 0,
    lead: { from: 0, seconds: 20, bytes: 80 * MiB },
    urgent: null,
    inFlight: 0,
    ...over,
  };
}

describe("planRequests (appendix F §2)", () => {
  it("asks for INIT first, then segments in start order, two per source", () => {
    const plan = planRequests(
      input({
        initPending: {
          0: { bytes: 1000, requested: false },
          1: { bytes: 500, requested: false },
        },
      }),
    );
    expect(plan).toEqual([
      { track: 0, index: null, bytes: 1000, urgent: true },
      { track: 1, index: null, bytes: 500, urgent: true },
    ]);
    expect(planRequests(input()).map((r) => [r.track, r.index])).toEqual([
      [0, 0],
      [1, 0],
    ]);
    expect(planRequests(input({ inFlight: 2 }))).toEqual([]);
  });

  it("keeps the reserved zone requestable when 16 MiB is otherwise used up", () => {
    // 後段已收齊等著依序附加；第 0 段的音訊缺洞仍可補請。
    const held: Record<string, SegmentHolding> = { "0:0": "received" };
    for (let i = 1; i < 8; i++) held[`0:${i}`] = "received";
    const p = planRequests(
      input({ receivedUnappendedBytes: 16 * MiB, inFlight: 1 }, held),
    );
    expect(p).toEqual([
      { track: 1, index: 0, bytes: 64 * 1024, urgent: false },
    ]);
  });

  it("stops prefetching past L + LEAD_S and past LEAD_BYTES", () => {
    const at20 = planRequests(input({ nextToAppend: { 0: 10, 1: 10 } }));
    expect(at20.map((r) => [r.track, r.index])).toEqual([
      [0, 10],
      [1, 10],
    ]);
    expect(planRequests(input({ nextToAppend: { 0: 11, 1: 11 } }))).toEqual([]);
    expect(planRequests(input({ aheadBytes: 80 * MiB }))).toEqual([]);
  });

  it("lets the urgent range bypass the lead limits up to 4 MiB + INIT (seek landing: audio at 101 s missing)", () => {
    // E = 100, S = 101：影像已用滿超前預算，101 秒起的音訊段缺。
    const held: Record<string, SegmentHolding> = { "0:50": "received" };
    const p = planRequests(
      input(
        {
          rows: Array.from(
            { length: 60 },
            (_, i) => [i * 2, i * 2 + 2, 1] as SegRow,
          ),
          entryIndex: 50,
          nextToAppend: { 0: 50, 1: 50 },
          aheadBytes: 80 * MiB,
          lead: { from: 100, seconds: 20, bytes: 80 * MiB },
          urgent: { from: 101, to: 101.5 },
        },
        held,
      ),
    );
    expect(p).toEqual([
      { track: 1, index: 50, bytes: 64 * 1024, urgent: true },
    ]);
    const big = planRequests(
      input({
        rows: Array.from({ length: 60 }, (_, i) => [i, i + 1, 1] as SegRow),
        size: () => 3 * MiB,
        tracks: [0],
        entryIndex: 10,
        nextToAppend: { 0: 10, 1: 10 },
        aheadBytes: 80 * MiB,
        lead: { from: 10, seconds: 20, bytes: 80 * MiB },
        urgent: { from: 10, to: 13 },
      }),
    );
    // 第一段在保留區之外也只超額 3 MiB；第二段會讓超額到 6 MiB > 4 MiB，不再放行。
    expect(big.map((r) => r.index)).toEqual([10]);
  });

  it("counts the existing overage from earlier exceptions toward the 4 MiB + INIT cap", () => {
    const base = {
      rows: Array.from({ length: 60 }, (_, i) => [i, i + 1, 1] as SegRow),
      size: () => 3 * MiB,
      tracks: [0] as TrackId[],
      entryIndex: 10,
      nextToAppend: { 0: 10, 1: 10 },
      lead: { from: 10, seconds: 20, bytes: 80 * MiB },
      urgent: { from: 10, to: 13 },
    };
    // 第一次：已在上限，放行 3 MiB。
    expect(
      planRequests(input({ ...base, aheadBytes: 80 * MiB })).map(
        (r) => r.index,
      ),
    ).toEqual([10]);
    // 第二次：先前的 3 MiB 已超額，再放 3 MiB 會到 6 MiB > 4 MiB。
    expect(
      planRequests(
        input(
          { ...base, aheadBytes: 80 * MiB, reservedBytes: 3 * MiB },
          { "0:10": "requested" },
        ),
      ),
    ).toEqual([]);
  });

  it("counts INIT in the same batch toward the exception cap", () => {
    // 已超額 3.5 MiB；同批 INIT 1 MiB 與 1.5 MiB 急件音訊 ⇒ 合計 6 MiB > 4 MiB + 1 MiB，急件不放行。
    const p = planRequests(
      input(
        {
          rows: Array.from({ length: 60 }, (_, i) => [i, i + 1, 1] as SegRow),
          size: (t) => (t === 0 ? 4 * MiB : 1.5 * MiB),
          initPending: {
            0: { bytes: 0, requested: false },
            1: { bytes: MiB, requested: false },
          },
          entryIndex: 10,
          nextToAppend: { 0: 11, 1: 10 },
          aheadBytes: 83.5 * MiB,
          lead: { from: 10, seconds: 20, bytes: 80 * MiB },
          urgent: { from: 10, to: 13 },
        },
        { "0:10": "appended" },
      ),
    );
    expect(p.map((r) => [r.track, r.index])).toEqual([[1, null]]);
  });

  it("host serve check: nack on stale config or closed gate, drop stale epoch, flag > 16 MiB in flight", () => {
    const current = {
      config: 3,
      epoch: 5,
      inFlightBytes: 15 * MiB,
      gateOpen: true,
    };
    expect(hostServeCheck({ config: 3, epoch: 5, bytes: MiB }, current)).toBe(
      "serve",
    );
    expect(hostServeCheck({ config: 2, epoch: 5, bytes: 1 }, current)).toBe(
      "nack",
    );
    expect(
      hostServeCheck(
        { config: 3, epoch: 5, bytes: 1 },
        { ...current, gateOpen: false },
      ),
    ).toBe("nack");
    expect(hostServeCheck({ config: 3, epoch: 4, bytes: 1 }, current)).toBe(
      "stale",
    );
    expect(
      hostServeCheck({ config: 3, epoch: 5, bytes: MiB + 1 }, current),
    ).toBe("violation");
  });
});
