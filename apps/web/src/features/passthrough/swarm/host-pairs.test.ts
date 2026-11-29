import type { Member } from "@project/shared";
import { expect, it, vi } from "vitest";
import type { SignalAck } from "../../../lib/signal";
import { SwarmHostPairs, type SwarmHostRequest } from "./host-pairs";

// 附錄 G §3、H：只配對直連、宣告過 swarm:hello 的收看者；有人改走 TURN 就撤銷他的配對。
const member = (id: string, conn: string): Member => ({
  memberId: id,
  nickname: id,
  role: "member",
  online: true,
  connId: conn.repeat(32).slice(0, 32),
  swarm: true,
});

function setup() {
  const requests: SwarmHostRequest[] = [];
  let pairId = 0;
  const direct = new Map([
    ["a", true],
    ["b", true],
  ]);
  const changed = vi.fn();
  const pairs = new SwarmHostPairs({
    request: async (m) => {
      requests.push(m);
      return {
        type: "ack",
        reqId: "1",
        ok: true,
        ...(m.type === "swarm:pair" ? { pairId: ++pairId } : {}),
      } as SignalAck;
    },
    direct: (id) => direct.get(id) ?? false,
    mode: vi.fn(),
    hint: vi.fn(),
    changed,
  });
  return { pairs, requests, direct, changed };
}

it("pairs direct viewers, counts a pair only after both report peerOpen, and unpairs one that moves to TURN", async () => {
  const { pairs, requests, direct } = setup();
  pairs.setEnabled(true);
  pairs.setLive(7);
  pairs.setMembers([member("a", "1"), member("b", "2")]);
  await vi.waitFor(() =>
    expect(requests.map((r) => r.type)).toEqual(["swarm:mode", "swarm:pair"]),
  );
  expect(pairs.direct("a", "b")).toBe(false);
  pairs.accept("a", "b", 1, true);
  expect(pairs.direct("a", "b")).toBe(false);
  pairs.accept("b", "a", 1, true);
  expect(pairs.direct("a", "b")).toBe(true);

  // b 的連線改走 TURN：不再可指派，並撤銷配對。
  direct.set("b", false);
  expect(pairs.direct("a", "b")).toBe(false);
  pairs.update();
  await vi.waitFor(() =>
    expect(requests.at(-1)).toEqual({
      type: "swarm:unpair",
      a: "a",
      b: "b",
      pairId: 1,
    }),
  );
});

it("drops all pairs when the host turns distribution off or the live generation changes", async () => {
  const { pairs, requests } = setup();
  pairs.setEnabled(true);
  pairs.setLive(7);
  pairs.setMembers([member("a", "1"), member("b", "2")]);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  pairs.accept("a", "b", 1, true);
  pairs.accept("b", "a", 1, true);
  pairs.setLive(8);
  expect(pairs.direct("a", "b")).toBe(false);
  pairs.setEnabled(false);
  await vi.waitFor(() =>
    expect(requests.at(-1)).toMatchObject({ type: "swarm:mode", on: false }),
  );
});
