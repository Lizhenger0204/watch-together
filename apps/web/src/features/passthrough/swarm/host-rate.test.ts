import { expect, it } from "vitest";
import type { HostPeerSession } from "../host/peer-session";
import type { HostMessage } from "../protocol/messages";
import type { Grant, SwarmGrants } from "./host-grants";
import { SwarmHostRate } from "./host-rate";

it("delivers every rate change when three retired neighbours are replaced", () => {
  const rates = new SwarmHostRate();
  const messages: HostMessage[] = [];
  const session = {
    link: { memberId: "recipient" },
    currentSource: {
      config: 4,
      model: { plan: { rows: [[0, 2, 1]] } },
      store: { tracks: () => [0], size: () => 4_000_000 },
      bitrate: 16_000_000,
    },
    currentEpoch: 2,
    paceMode: "steady",
    permitsSegment: () => true,
    sendSwarm: (message: HostMessage) => messages.push(message),
  } as unknown as HostPeerSession;
  const sync = (peers: string[]) => {
    const assignments = peers.map(
      (from, id) =>
        ({
          id,
          from,
          to: "recipient",
          config: 4,
          epoch: 2,
          index: 0,
          rateBps: 45_000_000,
        }) as Grant,
    );
    rates.syncStatus({
      session,
      grants: {
        values: () => assignments.values(),
        live: () => true,
      } as unknown as SwarmGrants,
      roster: () => undefined,
      now: 0,
      hostRateBps: 0,
    });
  };
  sync(["a", "b", "c"]);
  messages.length = 0;
  sync(["d", "e", "f"]);

  const updates = messages.filter((message) => message.type === "rate");
  expect(
    updates.every((update) => update.config === 4 && update.epoch === 2),
  ).toBe(true);
  expect(updates.every((update) => update.edges.length <= 3)).toBe(true);
  expect(
    updates.flatMap((update) => update.edges).map((edge) => edge.from),
  ).toEqual(["a", "b", "c", "d", "e", "f"]);
});
