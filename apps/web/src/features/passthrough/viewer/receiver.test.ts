import { expect, it } from "vitest";
import { PIECE_BYTES } from "../protocol/constants";
import { FrameKind } from "../protocol/frame";
import { EpochReceiver } from "./receiver";

it("keeps urgent requests in flight when managed streaming pauses", () => {
  const requested: number[] = [];
  const cancelled: number[] = [];
  let reqId = 0;
  const info = new Map([[0 as const, { size: 1024, pieces: ["hash"] }]]);
  const receiver = new EpochReceiver(
    1,
    0,
    2,
    [0],
    [
      [0, 1, 1],
      [1, 2, 2],
    ],
    new Map([
      [0, info],
      [1, info],
    ]),
    new Map(),
    true,
    {
      now: () => 0,
      sendReq: (req) => requested.push(req.reqId),
      sendCancel: (id) => cancelled.push(id),
      verify: async () => true,
      append: async () => {},
    },
    () => ++reqId,
  );
  receiver.plan({
    aheadBytes: 0,
    lead: { from: 0, seconds: 5, bytes: 4096 },
    urgent: { from: 0, to: 1 },
  });
  expect(requested).toEqual([1, 2]);
  receiver.cancelPrefetch();
  expect(cancelled).toEqual([2]);
  expect(receiver.inFlight).toBe(1);
  expect(receiver.reservedBytes).toBe(1024);
});

it.each([
  [0, 1],
  [1, 0],
])(
  "releases the whole retry reservation after partial delivery (%i then %i)",
  async (first, last) => {
    const size = PIECE_BYTES + 1024;
    let latestReq = 0;
    let nextReq = 0;
    const receiver = new EpochReceiver(
      1,
      0,
      1,
      [0],
      [[0, 1, 3]],
      new Map([[0, new Map([[0, { size, pieces: ["a", "b"] }]])]]),
      new Map(),
      true,
      {
        now: () => 0,
        sendReq: ({ reqId }) => {
          latestReq = reqId;
        },
        sendCancel: () => {},
        verify: async () => true,
        append: async () => {},
      },
      () => ++nextReq,
    );
    const plan = () =>
      receiver.plan({
        aheadBytes: 0,
        lead: { from: 0, seconds: 5, bytes: 4 * PIECE_BYTES },
        urgent: { from: 0, to: 1 },
      });
    const receive = (piece: number) =>
      receiver.piece(
        {
          kind: FrameKind.segment,
          config: 1,
          track: 0,
          index: 0,
          reqId: latestReq,
          piece,
          offset: 0,
        },
        new Uint8Array(piece === 0 ? PIECE_BYTES : 1024),
      );
    plan();
    expect(latestReq).toBe(1);
    await receive(first);
    receiver.nack(latestReq);
    expect(receiver.reservedBytes).toBe(0);
    plan();
    expect(latestReq).toBe(2);
    await receive(first);
    await receive(last);
    expect(receiver.appendedBytes).toBe(size);
    expect(receiver.waitingBytes).toBe(0);
    expect(receiver.reservedBytes).toBe(0);
    expect(receiver.inFlight).toBe(0);
  },
);
