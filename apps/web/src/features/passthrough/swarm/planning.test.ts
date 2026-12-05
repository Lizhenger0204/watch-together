import { expect, it } from "vitest";
import { PIECE_BYTES } from "../protocol/constants";
import { swarmBudget } from "./budget";
import { SwarmCache } from "./cache";
import { assignmentRuns, schedulePieces } from "./schedule";

const M = 1_000_000;

it.each([
  [40, 2, 1, 44, 48.4],
  [40, 4, 1, 44, 145.2],
  [40, 7, 1, 44, 290.4],
  [15, 2, 2, 33, 0],
  [15, 4, 3, 49.5, 18.15],
  [15, 7, 3, 49.5, 72.6],
])(
  "budgets %i Mbps for %i viewers (appendix D §8)",
  (media, size, seats, host, peers) => {
    const result = swarmBudget(110 * M, 0, [
      {
        size,
        mediaBps: media * M,
        uploadBps: (peers + 1) * M,
      },
    ]);
    expect(result.allocations[0]).toMatchObject({
      direct: seats,
      sufficient: true,
    });
    expect(result.allocations[0]!.hostBps / M).toBeCloseTo(host);
    expect(result.allocations[0]!.requiredBps / M).toBeCloseTo(peers);
    expect(result.spareBps / M).toBeCloseTo(77 - host);
  },
);

it("deducts fixed use before selecting direct seats and checks available upload", () => {
  const groups = [{ size: 3, mediaBps: 40 * M, uploadBps: 96 * M }];
  const enough = swarmBudget(110 * M, 0, groups);
  expect(enough.allocations[0]).toMatchObject({ direct: 1, sufficient: false });
  const fixed = swarmBudget(110 * M, 20 * M, groups);
  expect(fixed.allocations[0]).toMatchObject({ direct: 0, sufficient: false });
});

it("keeps advertised pieces for ten seconds even when capacity is exhausted", () => {
  const cache = new SwarmCache(PIECE_BYTES);
  const address = { config: 1, index: 0, track: 0 as const, piece: 0 };
  const data = new Uint8Array(PIECE_BYTES);
  cache.reset(1);
  expect(cache.retainVerified(address, data, PIECE_BYTES, 0, 2, 0)).toBe(true);
  expect(cache.have(() => [0, 1], 0)).toEqual([]);
  expect(cache.have(() => [0], 0)).toEqual([[0, 1]]);
  const other = { ...address, index: 1 };
  cache.expire(3, 5, 9999);
  expect(cache.retainVerified(other, data, PIECE_BYTES, 3, 4, 9999)).toBe(
    false,
  );
  expect(cache.get(address)).toBe(data);
  cache.expire(3, 5, 10000);
  expect(cache.get(address)).toBeUndefined();
  expect(cache.retainVerified(other, data, PIECE_BYTES, 3, 4, 10000)).toBe(
    true,
  );
  cache.reset(2);
  expect(cache.get(other)).toBeUndefined();
});

it("relays a piece only after its parent receives it and respects the edge clock", () => {
  const audience = ["a", "b", "c"].map((id) => ({
    id,
    uploadBps: 8 * M,
    deadline: 3500,
    hasPiece: () => false,
  }));
  const edgeTimes = new Map([["a:b", 900]]);
  const { assignments, missing } = schedulePieces({
    audience,
    roots: ["a"],
    sizes: [250_000, 250_000],
    now: 0,
    hostRateBps: 8 * M,
    edgeTimes,
    edge: (from, to) =>
      (from === "a" && to === "b") || (from === "b" && to === "c")
        ? { rateBps: 8 * M, signalingMs: 600 }
        : undefined,
  });
  expect(missing.filter((m) => m.to === "c")).toEqual([]);
  expect(
    assignments.map(({ from, to, start, end }) => [from, to, start, end]),
  ).toEqual([
    ["host", "a", 0, 250],
    ["a", "b", 900, 1150],
    ["b", "c", 1150, 1400],
    ["host", "a", 250, 500],
    ["a", "b", 1150, 1400],
    ["b", "c", 1400, 1650],
  ]);
  expect(assignmentRuns(assignments, 1500).map((run) => run.pieces)).toEqual([
    [0, 2],
    [0, 2],
    [0, 2],
  ]);
  const first = assignments[1]!;
  expect(
    assignmentRuns(
      [first, { ...first, piece: 1, start: first.end + 1501 }],
      1500,
    ),
  ).toHaveLength(2);
});

it("caps per-edge rate and serializes multi-source pieces per recipient at maxReceiveBps", () => {
  const audience = ["a", "b", "c"].map((id) => ({
    id,
    uploadBps: 40 * M,
    deadline: 5000,
    hasPiece: (p: number) => (id === "a" && p === 0) || (id === "b" && p === 1),
  }));
  const recvTimes = new Map<string, number>();
  const { assignments, missing } = schedulePieces({
    audience,
    roots: [],
    sizes: [250_000, 250_000],
    now: 0,
    hostRateBps: 40 * M,
    maxReceiveBps: 8 * M,
    edgeTimes: new Map(),
    recvTimes,
    edge: (from, to) =>
      to === "c" && (from === "a" || from === "b")
        ? { rateBps: 40 * M, signalingMs: 100 }
        : undefined,
  });
  expect(missing.filter((m) => m.to === "c")).toEqual([]);
  const toC = assignments.filter((a) => a.to === "c");
  expect(toC).toHaveLength(2);
  // 每條邊都被壓在 8 Mbps（1.0×），且 a→c 與 b→c 在 c 的接收時間軸上不可重疊。
  expect(toC[0]!.rateBps).toBe(8 * M);
  expect(toC[1]!.rateBps).toBe(8 * M);
  expect(toC[1]!.start).toBeGreaterThanOrEqual(toC[0]!.end);
});

it("applies each recipient’s fill, steady and pause limit without blocking the other recipients", () => {
  const audience = ["source", "filling", "steady", "paused"].map((id) => ({
    id,
    uploadBps: 150 * M,
    deadline: 60_000,
    hasPiece: () => id === "source",
  }));
  const caps: Record<string, number> = {
    filling: 100 * M,
    steady: 10 * M,
    paused: 0,
  };
  const { assignments } = schedulePieces({
    audience,
    roots: [],
    sizes: [250_000],
    now: 0,
    hostRateBps: 0,
    maxReceiveBps: (id) => caps[id] ?? Infinity,
    edgeTimes: new Map(),
    recvTimes: new Map(),
    edge: (from) =>
      from === "source" ? { rateBps: 150 * M, signalingMs: 0 } : undefined,
  });
  expect(assignments.map(({ to, rateBps }) => [to, rateBps])).toEqual([
    ["filling", 100 * M],
    ["steady", 10 * M],
  ]);
});
