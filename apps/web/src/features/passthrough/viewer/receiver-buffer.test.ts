import { expect, it } from "vitest";
import { MiB } from "../protocol/constants";
import { EpochReceiver, type SegInfo } from "./receiver";
import { stepReceiver, viewerStartBuffer } from "./receiver-step";
import type { SegRow } from "../segment/segtable";

it("tests the real fragments across the first second, without extrapolating a short VBR peak", () => {
  const rows: SegRow[] = [
    [0, 0.125, 1],
    [0.125, 0.5, 0],
    [0.5, 1, 0],
  ];
  const segments = new Map<number, Map<0 | 1, SegInfo>>();
  const publish = (index: number, video: number, audio: number) =>
    segments.set(
      index,
      new Map([
        [0, { size: video, pieces: [] }],
        [1, { size: audio, pieces: [] }],
      ]),
    );
  publish(0, 3_249_000, 1_000);
  publish(1, 937_499, 1);
  const receiver = new EpochReceiver(
    2,
    0,
    4,
    [0, 1],
    rows,
    segments,
    new Map(),
    true,
    {
      now: () => 0,
      sendReq: () => {},
      sendCancel: () => {},
      verify: async () => true,
      append: async () => {},
    },
    () => 0,
  );
  const waiting = { from: 0, to: 1 };
  const start = viewerStartBuffer(rows, receiver, 60_000_000, 20 * MiB, 1);
  expect(start.seconds(0)).toBe(1);
  expect(receiver.requiredBytes(waiting)).toBeUndefined();
  expect(start.blocked(waiting)).toBe(false);
  publish(2, 1_249_999, 1);
  expect(receiver.requiredBytes(waiting)).toBe(5_437_500);
  expect(start.blocked(waiting)).toBe(false);
});

it("counts full fragments on both tracks when a mandatory first second exceeds the cap", () => {
  const rows: SegRow[] = Array.from({ length: 8 }, (_, i) => [
    i / 8,
    (i + 1) / 8,
    0,
  ]);
  const segments = new Map(
    rows.map((_, i) => [
      i,
      new Map<0 | 1, SegInfo>([
        [0, { size: 3 * MiB, pieces: [] }],
        [1, { size: 4096, pieces: [] }],
      ]),
    ]),
  );
  const receiver = new EpochReceiver(
    2,
    0,
    4,
    [0, 1],
    rows,
    segments,
    new Map(),
    true,
    {
      now: () => 0,
      sendReq: () => {},
      sendCancel: () => {},
      verify: async () => true,
      append: async () => {},
    },
    () => 0,
  );
  expect(
    viewerStartBuffer(rows, receiver, 60_000_000, 20 * MiB, 1).blocked({
      from: 0,
      to: 1,
    }),
  ).toBe(true);
});

it("plans only the missing playback fragment after crossing the quota-reduced high watermark", () => {
  const rows: SegRow[] = [
    [0, 2, 1],
    [2, 4, 0],
    [4, 6, 0],
  ];
  const segs = new Map(
    rows.map((_, index) => [
      index,
      new Map<0 | 1, SegInfo>([[0, { size: 3 * MiB, pieces: [] }]]),
    ]),
  );
  const requested: (number | null)[] = [];
  const receiver = new EpochReceiver(
    2,
    0,
    4,
    [0],
    rows,
    segs,
    new Map(),
    true,
    {
      now: () => 0,
      mediaBps: 60_000_000,
      sendReq: ({ index }) => requested.push(index),
      sendCancel: () => {},
      verify: async () => true,
      append: async () => {},
    },
    () => requested.length + 1,
  );
  receiver.nextToAppend[0] = 1;
  const plan = {
    aheadBytes: 8_000_000,
    aheadSeconds: 3,
    lead: { from: 0, seconds: (20 * MiB * 8) / 60_000_000, bytes: 20 * MiB },
    urgent: { from: 3, to: 4 },
  };
  receiver.plan(plan);
  expect(requested).toEqual([]);
  receiver.plan({ ...plan, needed: plan.urgent });
  expect(requested).toEqual([1]);
});

it("reports the positioning range as urgent when playback is waiting at the upper watermark", () => {
  const rows: SegRow[] = [
    [0, 2, 1],
    [2, 4, 0],
    [4, 6, 0],
  ];
  const receiver = new EpochReceiver(
    2,
    0,
    5,
    [0],
    rows,
    new Map(),
    new Map(),
    true,
    {
      now: () => 0,
      mediaBps: 60_000_000,
      sendReq: () => {},
      sendCancel: () => {},
      verify: async () => true,
      append: async () => {},
    },
    () => 0,
  );
  stepReceiver({
    receiver,
    sink: {
      endOfStream: async () => {},
      trim: async () => {},
      aheadSeconds: () => 3,
      buffered: () => [],
    },
    result: {
      expected: 0.5,
      display: 0,
      report: "buffering",
      driftMs: null,
      lagMs: null,
      aligned: false,
      seekAligned: false,
      playing: false,
      state: "waitData",
      waitRange: { from: 0.5, to: 4.5 },
    },
    entryTime: 0,
    end: 6,
    bitrate: 60_000_000,
    leadBytes: 20 * MiB,
    wait: { urgent: () => null },
    currentTime: 0,
  });
  expect(receiver.need).toEqual({ from: 0, to: 5, initBytes: 0 });
});
