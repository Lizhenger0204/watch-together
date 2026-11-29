import type { SignalData } from "@project/shared";
import { expect, it, vi } from "vitest";
import { createFakePeerConnectionFactory } from "../../transport/common/rtc-fake";
import { SwarmViewerPeers, type SwarmClientMessage } from "./viewer-peers";

it("recovers a missing pair notification from a hint and offers only after authorization", async () => {
  const { factory, connections } = createFakePeerConnectionFactory();
  const outgoing: SwarmClientMessage[] = [];
  const peers = new SwarmViewerPeers({
    send: (message) => (outgoing.push(message), true),
    iceServers: async () => [
      { urls: ["stun:stun.invalid", "turn:turn.invalid"], username: "ignored" },
    ],
    opened: vi.fn(),
    closed: vi.fn(),
    factory,
  });
  try {
    peers.auth("a");
    expect(outgoing).toEqual([{ type: "swarm:hello", version: 1 }]);
    peers.setEnabled(true);
    peers.hint({ peer: "b", pairId: 1 });
    expect(outgoing.slice(1)).toEqual([
      { type: "swarm:check" },
      { type: "swarm:check" },
    ]);
    expect(connections).toHaveLength(0);
    peers.receive({ type: "swarm:valid", pairs: [{ peer: "b", pairId: 1 }] });
    await vi.waitFor(() =>
      expect(outgoing).toContainEqual(
        expect.objectContaining({ type: "peer:signal", to: "b", pairId: 1 }),
      ),
    );
    expect(connections[0]?.configuration).toEqual({
      iceServers: [{ urls: ["stun:stun.invalid"] }],
    });
    peers.auth("a");
    expect(connections[0]?.closed).toBe(true);
  } finally {
    peers.reset();
  }
});

it("holds a previously unknown offer until the check authorizes it", async () => {
  const { factory, connections } = createFakePeerConnectionFactory();
  const outgoing: SwarmClientMessage[] = [];
  const peerPc = factory({});
  const offer = await peerPc.createOffer();
  const peers = new SwarmViewerPeers({
    send: (message) => (outgoing.push(message), true),
    iceServers: async () => [],
    opened: vi.fn(),
    closed: vi.fn(),
    factory,
  });
  try {
    peers.auth("b");
    peers.setEnabled(true);
    const data: SignalData = { ...offer, type: "offer", negotiationId: "5" };
    peers.receive({ type: "peer:signal", from: "a", pairId: 5, data });
    expect(outgoing.at(-1)).toEqual({ type: "swarm:check" });
    expect(connections).toHaveLength(1);
    peers.receive({ type: "swarm:valid", pairs: [{ peer: "a", pairId: 5 }] });
    await vi.waitFor(() =>
      expect(outgoing).toContainEqual(
        expect.objectContaining({
          type: "peer:signal",
          to: "a",
          pairId: 5,
          data: expect.objectContaining({ type: "answer" }),
        }),
      ),
    );
    peers.receive({ type: "swarm:valid", pairs: [] });
    expect(connections[1]?.closed).toBe(true);
  } finally {
    peers.reset();
    peerPc.close();
  }
});
