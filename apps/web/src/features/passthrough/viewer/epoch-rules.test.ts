import { expect, it } from "vitest";
import type { SegRow } from "../segment/segtable";
import { outsideEpoch } from "./epoch-rules";

it("keeps the host-selected future entry while locating, unless the host seeks", () => {
  const rows: SegRow[] = [
    [0, 2, 1],
    [2, 4, 1],
  ];
  const receiver = { entry: 1, nextToAppend: { 0: 2, 1: 2 } };
  const sink = { tracks: [0 as const], covers: () => false };
  const pending = {
    waitRange: { from: 1.25, to: 1.75 },
    aligned: false,
    seekChanged: false,
  };
  expect(outsideEpoch(rows, receiver, sink, pending)).toBe(false);
  expect(
    outsideEpoch(rows, receiver, sink, { ...pending, seekChanged: true }),
  ).toBe(true);
  expect(
    outsideEpoch(rows, receiver, sink, { ...pending, aligned: true }),
  ).toBe(true);
});
