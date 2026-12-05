import { expect, it } from "vitest";
import { PIECE_BYTES } from "../protocol/constants";
import { FrameKind } from "../protocol/frame";
import { EpochReceiver } from "./receiver";
import { ReceiverDrains } from "./receiver-drains";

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

it("does not request from a neighbour while the host is sending (host alone already uses f × b_k)", async () => {
  const sent: { reqId: number; from: string; pieces: [number, number] }[] = [];
  let nextReq = 0;
  const size = PIECE_BYTES * 2;
  const receiver = new EpochReceiver(
    1,
    0,
    2,
    [0],
    [[0, 2, 3]],
    new Map([[0, new Map([[0, { size, pieces: ["h0", "h1"] }]])]]),
    new Map(),
    true,
    {
      now: () => 0,
      mediaBps: 40_000_000,
      sourceCount: () => 2,
      routes: () => [
        { from: "host", pieces: [0, 1] },
        { from: "peer-b", pieces: [1, 2], grantId: 7, edgeRateBps: 40_000_000 },
      ],
      sendReq: ({ reqId, pieces, source }) => {
        sent.push({ reqId, from: source?.from ?? "host", pieces });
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
      urgent: { from: 0, to: 2 },
    });
  // 房主以 f × b_k 送就用滿：peer-b 的請求必須暫緩，不可同時雙源並行造成約 2 倍。
  plan();
  expect(sent).toEqual([{ reqId: 1, from: "host", pieces: [0, 1] }]);

  // host 第 0 塊送完後，才接著向 peer-b 請求第 1 塊。
  await receiver.piece(
    {
      kind: FrameKind.segment,
      config: 1,
      track: 0,
      index: 0,
      reqId: 1,
      piece: 0,
      offset: 0,
    },
    new Uint8Array(PIECE_BYTES),
  );
  plan();
  expect(sent).toEqual([
    { reqId: 1, from: "host", pieces: [0, 1] },
    { reqId: 2, from: "peer-b", pieces: [1, 2] },
  ]);
});

it("tracks partial frame progress so queued requests on an active source do not falsely time out", () => {
  let now = 0;
  const cancels: number[] = [];
  let nextReq = 0;
  const receiver = new EpochReceiver(
    1,
    0,
    2,
    [0, 1],
    [[0, 2, 3]],
    new Map([
      [
        0,
        new Map([
          [0, { size: 32_000, pieces: ["hv"] }],
          [1, { size: 16_000, pieces: ["ha"] }],
        ]),
      ],
    ]),
    new Map(),
    true,
    {
      now: () => now,
      sendReq: () => {},
      sendCancel: (reqId) => cancels.push(reqId),
      verify: async () => true,
      append: async () => {},
    },
    () => ++nextReq,
  );
  // 同時對同一來源（host）發出兩筆急件（影像 req 1、音訊 req 2）。
  receiver.plan({
    aheadBytes: 0,
    lead: { from: 0, seconds: 5, bytes: 4 * PIECE_BYTES },
    urgent: { from: 0, to: 2 },
  });
  // host 在 1.0× 低位元率下逐幀送 req 1（總耗時 2 秒）：每 500 ms 收到一幀 partial，兩筆都不應誤判逾時。
  for (const t of [500, 1_000, 1_500, 2_000]) {
    now = t;
    receiver.progress(1);
    receiver.checkTimeouts();
    expect(cancels).toEqual([]);
  }
  // 來源真正停頓超過 1.5 秒後，兩筆都會逾時取消。
  now = 3_600;
  receiver.checkTimeouts();
  expect(cancels).toEqual([1, 2]);
});

it.each([
  [
    "between the watermarks: admits both neighbours when the quotas fit b_k",
    1_000_000,
    12,
    2,
  ],
  [
    "between the watermarks: defers the second neighbour above b_k of this quiet slot",
    1_500_000,
    10,
    1,
  ],
  [
    "near the low watermark: still defers the second neighbour above b_k",
    1_500_000,
    10.5,
    1,
  ],
  [
    "below the low watermark: fast fill admits both (cap 100 Mbps)",
    1_500_000,
    9.99,
    2,
  ],
])(
  "%s (cross-source total, appendix D §4)",
  (_name, edgeRateBps, ahead, expected) => {
    const sent: string[] = [];
    let nextReq = 0;
    // 時段 2 秒、512 KiB → b_k ≈ 2.1 Mbps；全片平均 40 Mbps 不能拿來放寬。
    const size = PIECE_BYTES * 2;
    const receiver = new EpochReceiver(
      1,
      0,
      2,
      [0],
      [[0, 2, 3]],
      new Map([[0, new Map([[0, { size, pieces: ["h0", "h1"] }]])]]),
      new Map(),
      true,
      {
        now: () => 0,
        mediaBps: 40_000_000,
        sourceCount: () => 2,
        routes: () => [
          { from: "peer-b", pieces: [0, 1], grantId: 1, edgeRateBps },
          { from: "peer-c", pieces: [1, 2], grantId: 2, edgeRateBps },
        ],
        sendReq: ({ source }) => sent.push(source?.from ?? "host"),
        sendCancel: () => {},
        verify: async () => true,
        append: async () => {},
      },
      () => ++nextReq,
    );
    receiver.plan({
      aheadBytes: 0,
      aheadSeconds: ahead,
      lead: { from: 0, seconds: 16.7, bytes: 80 * 1024 * 1024 },
      urgent: { from: 0, to: 2 },
    });
    expect(sent).toEqual(["peer-b", "peer-c"].slice(0, expected));
  },
);

it("applies single and combined edge limits and waits for old sources across epochs", () => {
  const sent: string[] = [];
  const canceled: [number, boolean | undefined][] = [];
  const drains = new ReceiverDrains();
  const size = 2 * PIECE_BYTES;
  let id = 0;
  let replace = false;
  const makeReceiver = (epoch: number) =>
    new EpochReceiver(
      epoch,
      0,
      1,
      [0],
      [[0, (size * 8) / 20_000_000, 3]],
      new Map([[0, new Map([[0, { size, pieces: ["a", "b"] }]])]]),
      new Map(),
      true,
      {
        now: () => 0,
        mediaBps: 40_000_000,
        sourceCount: () => 3,
        willDrain: () => true,
        drains,
        routes: () =>
          replace
            ? [{ from: "host", pieces: [0, 2] }]
            : [
                {
                  from: "a",
                  pieces: [0, 1],
                  grantId: 1,
                  edgeRateBps: 45_000_000,
                },
                {
                  from: "b",
                  pieces: [1, 2],
                  grantId: 2,
                  edgeRateBps: 45_000_000,
                },
              ],
        sendReq: ({ source }) => sent.push(source?.from ?? "host"),
        sendCancel: (id, _source, drain) => canceled.push([id, drain]),
        verify: async () => true,
        append: async () => {},
      },
      () => ++id,
    );
  const receiver = makeReceiver(3);
  const plan = (receiver: EpochReceiver) =>
    receiver.plan({
      aheadBytes: 0,
      aheadSeconds: 10,
      lead: { from: 0, seconds: 16, bytes: 80 * 1024 * 1024 },
      urgent: { from: 0, to: 1 },
    });
  plan(receiver);
  expect(sent).toEqual([]);
  receiver.updateEdgeRates([
    { from: "a", edgeRateBps: 10_000_000 },
    { from: "b", edgeRateBps: 10_000_000 },
  ]);
  plan(receiver);
  expect(sent).toEqual(["a", "b"]);

  replace = true;
  receiver.retireSource("a");
  receiver.retireSource("b");
  expect(canceled).toEqual([
    [1, true],
    [2, true],
  ]);
  const next = makeReceiver(4);
  drains.acknowledge(1, "b");
  drains.acknowledge(2, "b");
  plan(next);
  expect(sent).toEqual(["a", "b"]);
  drains.acknowledge(1, "a");
  plan(next);
  expect(sent).toEqual(["a", "b", "host"]);
});
