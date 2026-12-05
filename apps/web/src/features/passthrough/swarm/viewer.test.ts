import { expect, it, vi } from "vitest";
import { PIECE_BYTES } from "../protocol/constants";
import { encodeFrame, FrameKind } from "../protocol/frame";
import type { EpochReceiver, SegInfo } from "../viewer/receiver";
import { ReceiverDrains } from "../viewer/receiver-drains";
import { ViewerSwarm } from "./viewer";

// 收看端只照有效的收看者指派要；來源不能用（連線不在、指派過期、已封鎖）的塊改向房主要（附錄 F §2）。
it("falls back to the host for pieces whose viewer source cannot be used", () => {
  const swarm = new ViewerSwarm({
    send: () => true,
    iceServers: async () => [],
    savedUploadMbps: 30,
  });
  const size = PIECE_BYTES * 3;
  const segments = new Map([
    [5, new Map<0 | 1, SegInfo>([[0, { size, pieces: ["a", "b", "c"] }]])],
  ]);
  const sent: unknown[] = [];
  swarm.attach({
    send: (m) => sent.push(m),
    receiver: () => null,
    drains: new ReceiverDrains(),
    piece: () => {},
    hostClock: () => 1_000,
    offset: () => 0,
    rows: () => [],
    segments: () => segments,
    audit: () => false,
    hostChunk: () => 65_536,
  });
  swarm.configure(1, 1_000_000);
  expect(swarm.routes(0, 5)).toBeNull(); // 散布沒開：照舊全部向房主要
  swarm.onHost({ type: "swarmMode", on: true });
  expect(sent).toContainEqual(
    expect.objectContaining({ type: "relay", on: false, reason: "self" }),
  );
  swarm.onHost({
    type: "seg",
    config: 1,
    index: 5,
    tracks: [{ track: 0, size, pieces: ["a", "b", "c"] }],
    sources: [
      {
        from: "peer-x",
        track: 0,
        pieces: [0, 2],
        grantId: 1,
        expiresAt: 5_000,
        firstAt: 1_000,
        edgeRateBps: 1_000_000,
      },
      { from: "host", track: 0, pieces: [2, 3] },
    ],
  });
  // 還沒和 peer-x 連上：三塊都向房主要。
  expect(swarm.routes(0, 5)).toEqual([{ from: "host", pieces: [0, 3] }]);
  expect(swarm.routes(1, 5)).toEqual([]); // 沒有這一軌
});

// T-147 複審必修 3：鄰居送來的塊交給收看端（附加失敗由收看端降層），不因本機錯誤關掉鄰居連線。
it("hands complete neighbour pieces to the session without closing the link", () => {
  const swarm = new ViewerSwarm({
    send: () => true,
    iceServers: async () => [],
    savedUploadMbps: 30,
  });
  const delivered: number[] = [];
  swarm.attach({
    send: () => {},
    receiver: () =>
      ({
        target: () => ({ status: "active", pieceSize: 4 }),
      }) as unknown as EpochReceiver,
    drains: new ReceiverDrains(),
    piece: (header) => delivered.push(header.piece),
    hostClock: () => 1_000,
    offset: () => 0,
    rows: () => [],
    segments: () => new Map(),
    audit: () => false,
    hostChunk: () => 65_536,
  });
  swarm.configure(1, 1_000_000);
  const channel = () => ({
    onmessage: null as ((event: { data: unknown }) => void) | null,
    close: vi.fn(),
    send: vi.fn(),
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const link = { control: channel(), data: channel(), maxMessageSize: null };
  (swarm as unknown as { add(p: string, id: number, l: unknown): void }).add(
    "peer-x",
    1,
    link,
  );
  const frame = encodeFrame(
    {
      kind: FrameKind.segment,
      track: 0,
      piece: 2,
      config: 1,
      index: 5,
      reqId: 1,
      offset: 0,
    },
    Uint8Array.of(1, 2, 3, 4),
  );
  link.data.onmessage!({ data: frame.buffer });
  expect(delivered).toEqual([2]);
  expect(link.data.close).not.toHaveBeenCalled();
});

it("applies rate updates only to the current config and epoch", () => {
  const swarm = new ViewerSwarm({
    send: () => true,
    iceServers: async () => [],
    savedUploadMbps: 30,
  });
  const updateEdgeRates = vi.fn();
  swarm.attach({
    send: () => {},
    receiver: () => ({ epoch: 2, updateEdgeRates }) as unknown as EpochReceiver,
    drains: new ReceiverDrains(),
    piece: () => {},
    hostClock: () => 1_000,
    offset: () => 0,
    rows: () => [],
    segments: () => new Map(),
    audit: () => false,
    hostChunk: () => 65_536,
  });
  swarm.configure(3, 20_000_000);
  const edges = [{ from: "peer-x", edgeRateBps: 10_000_000 }];
  swarm.onHost({ type: "rate", config: 2, epoch: 2, hostRateBps: 0, edges });
  swarm.onHost({ type: "rate", config: 3, epoch: 1, hostRateBps: 0, edges });
  expect(updateEdgeRates).not.toHaveBeenCalled();
  swarm.onHost({ type: "rate", config: 3, epoch: 2, hostRateBps: 0, edges });
  expect(updateEdgeRates).toHaveBeenCalledExactlyOnceWith(edges);
});
