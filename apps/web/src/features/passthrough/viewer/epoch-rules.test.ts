import { expect, it } from "vitest";
import type { SegRow } from "../segment/segtable";
import { effectiveEntryTime, outsideEpoch } from "./epoch-rules";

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

it("clamps entry 0 time to config.start when audio starts later than video", () => {
  const rows: SegRow[] = [
    [0, 2, 1],
    [2, 4, 1],
  ];
  expect(effectiveEntryTime(rows, 0, 0.5)).toBe(0.5);
  expect(effectiveEntryTime(rows, 1, 0.5)).toBe(2);
  expect(effectiveEntryTime(rows, 0, undefined)).toBe(0);
});
