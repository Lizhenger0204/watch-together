import type { Member, ServerMessage } from "@project/shared";
import { expect, it, vi } from "vitest";
import type { SignalAck } from "../../../lib/signal";
import type { HostPeerSession } from "../host/peer-session";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
import { SwarmHost } from "./host";

// 房主端接線：短缺時真的降一層（附錄 D §4 第 5 點）、卡住的來源停派（§4）。
const M = 1_000_000;

function viewer(id: string) {
  const sent: HostMessage[] = [];
  const session = {
    link: { memberId: id, path: () => "direct" },
    canSwarm: true,
    tier: "transcode",
    currentEpoch: 1,
    currentSource: { config: 1, bitrate: 40 * M },
    sendSwarm: (m: HostMessage) => sent.push(m),
    fallback: vi.fn(),
  };
  return {
    session: session as unknown as HostPeerSession,
    sent,
    fallback: session.fallback,
  };
}

async function room(ids: string[]) {
  let now = 0;
  let pairId = 0;
  const host = new SwarmHost({
    request: async (m) =>
      ({
        type: "ack",
        reqId: "1",
        ok: true,
        ...(m.type === "swarm:pair" ? { pairId: ++pairId } : {}),
      }) as SignalAck,
    now: () => now,
    uploadBps: () => 110 * M,
    liveBitrate: () => 8 * M,
    state: () => null,
    rebalance: vi.fn(),
  });
  const members: Member[] = ids.map((id, i) => ({
    memberId: id,
    nickname: id,
    role: "member",
    online: true,
    connId: `${i}`.repeat(32),
    swarm: true,
  }));
  host.setOptedIn(true);
  host.signal({
    type: "room:snapshot",
    you: { role: "host" },
    room: { mode: "p2p" },
    stream: { liveId: 7 },
    members,
  } as unknown as ServerMessage);
  const viewers = new Map(ids.map((id) => [id, viewer(id)]));
  for (const v of viewers.values()) host.update(v.session);
  // 開啟散布後房主會對每位送 swarmMode { on: true }。
  await vi.waitFor(() =>
    expect(viewers.get(ids[0]!)!.sent).toContainEqual({
      type: "swarmMode",
      on: true,
    }),
  );
  const status = (id: string, extra: object = {}) =>
    host.status(viewers.get(id)!.session, {
      type: "status",
      state: "playing",
      aligned: true,
      ...extra,
    } as Extract<ViewerMessage, { type: "status" }>);
  return { host, viewers, status, tick: (ms: number) => (now += ms) };
}

it("fallbacks the viewer picked by a shortage instead of only dropping them from the swarm", async () => {
  const { host, viewers, status, tick } = await room(["a", "b", "c"]);
  const relay = (id: string, on: boolean, upMbps: number) =>
    host.control(viewers.get(id)!.session, {
      type: "relay",
      on,
      upMbps,
      ...(on ? {} : { reason: "manual" }),
    });
  relay("a", false, 0); // 最早加入、只下載
  relay("b", true, 30);
  relay("c", true, 30);
  status("a");
  for (let w = 0; w < 2; w++) {
    tick(10_000);
    status("a");
  }
  expect(viewers.get("a")!.fallback).toHaveBeenCalledWith("budget");
  expect(viewers.get("a")!.sent.at(-1)).toEqual({
    type: "swarmMode",
    on: false,
  });
  expect(viewers.get("b")!.fallback).not.toHaveBeenCalled();
});
