import { describe, expect, test } from "vitest";
import type { RoomState, SwarmPair } from "../src/room/room";
import type { Effect } from "../src/signaling/process";
import { onMessage } from "../src/signaling/process";
import {
  PEER_SIGNAL_FORBIDDEN,
  membersForHost,
  onSwarmMessage,
  pairValid,
  reconcileSwarm,
  type Conns,
  type SwarmMessage,
} from "../src/signaling/swarm";
import { T0, roomWith } from "./process-fixture";

// swarm-signaling.md：配對、轉送條件與撤銷的純邏輯。

const A = "a".repeat(32);
const B = "b".repeat(32);
const H = "f".repeat(32);
const online = new Set(["host", "a", "b"]);
const conns = (over: Record<string, { connId: string; swarm: boolean }> = {}) =>
  new Map([
    ["host", { connId: H, swarm: false }],
    ["a", { connId: A, swarm: true }],
    ["b", { connId: B, swarm: true }],
    ...Object.entries(over),
  ]) as Conns;

const PAIR: SwarmPair = {
  pairId: 1,
  a: "a",
  aConn: A,
  b: "b",
  bConn: B,
  liveId: 3,
};
const LIVE3 = { live: true, title: "電影", startedAt: T0, liveId: 3 };

function liveRoom(over: Partial<RoomState> = {}): RoomState {
  return roomWith({
    stream: LIVE3,
    liveSeq: 3,
    swarm: { on: true, nextPairId: 2, pairs: [PAIR] },
    ...over,
  });
}

function run(
  state: RoomState,
  sender: string,
  message: SwarmMessage,
  c: Conns = conns(),
) {
  const member = state.members.find((m) => m.memberId === sender)!;
  const senderConn = c.get(sender)?.connId ?? "";
  return onSwarmMessage(state, member, senderConn, message, c, online);
}

const toConn = (effects: Effect[], connId: string) =>
  effects.flatMap((e) =>
    e.kind === "send" && "connId" in e.to && e.to.connId === connId
      ? [e.message]
      : [],
  );
const toSelf = (effects: Effect[]) =>
  effects.flatMap((e) =>
    e.kind === "send" && "conn" in e.to ? [e.message] : [],
  );

const SDP =
  "v=0\r\nc=IN IP4 203.0.113.7\r\na=candidate:1 1 udp 1 203.0.113.7 9 typ srflx";
const signal = (to: string, pairId = 1): SwarmMessage => ({
  type: "peer:signal",
  to,
  pairId,
  data: { type: "offer", negotiationId: "n1", sdp: SDP },
});

describe("pairValid", () => {
  test("條件全部成立才有效", () => {
    expect(pairValid(liveRoom(), PAIR, conns())).toBe(true);
  });

  test.each([
    [
      "模式已關",
      liveRoom({ swarm: { on: false, nextPairId: 2, pairs: [PAIR] } }),
      conns(),
    ],
    ["切到轉發", liveRoom({ mode: "relay" }), conns()],
    [
      "停播",
      liveRoom({ stream: { live: false, title: null, startedAt: null } }),
      conns(),
    ],
    ["換了直播世代", liveRoom({ stream: { ...LIVE3, liveId: 4 } }), conns()],
    [
      "一方被移出房間",
      {
        ...liveRoom(),
        members: liveRoom().members.filter((m) => m.memberId !== "b"),
      },
      conns(),
    ],
    [
      "一方換了連線",
      liveRoom(),
      conns({ b: { connId: "c".repeat(32), swarm: true } }),
    ],
    [
      "一方沒宣告 swarm:hello",
      liveRoom(),
      conns({ b: { connId: B, swarm: false } }),
    ],
  ])("%s → 無效", (_name, state, c) => {
    expect(pairValid(state, PAIR, c)).toBe(false);
  });

  test("一方不在線 → 無效", () => {
    const c = new Map(conns());
    c.delete("a");
    expect(pairValid(liveRoom(), PAIR, c)).toBe(false);
  });
});

describe("reconcileSwarm", () => {
  test("沒有變動時回傳同一個 state、不送訊息", () => {
    const state = liveRoom();
    const out = reconcileSwarm(state, conns());
    expect(out.state).toBe(state);
    expect(out.effects).toEqual([]);
  });

  test("一方斷線：刪除配對，只通知仍在線的登記連線", () => {
    const c = new Map(conns());
    c.delete("b");
    const out = reconcileSwarm(liveRoom(), c);
    expect(out.state.swarm?.pairs).toEqual([]);
    expect(toConn(out.effects, A)).toEqual([
      { type: "swarm:unpaired", peer: "b", pairId: 1 },
    ]);
    expect(toConn(out.effects, B)).toEqual([]);
  });

  test("停播：on 改為 false、撤銷全部並通知雙方", () => {
    const out = reconcileSwarm(
      liveRoom({ stream: { live: false, title: null, startedAt: null } }),
      conns(),
    );
    expect(out.state.swarm).toMatchObject({ on: false, pairs: [] });
    expect(toConn(out.effects, A)).toHaveLength(1);
    expect(toConn(out.effects, B)).toHaveLength(1);
  });

  test("被新連線取代：舊連線不通知，另一方收到 unpaired", () => {
    const out = reconcileSwarm(
      liveRoom(),
      conns({ a: { connId: "d".repeat(32), swarm: false } }),
    );
    expect(out.state.swarm?.pairs).toEqual([]);
    expect(toConn(out.effects, A)).toEqual([]);
    expect(toConn(out.effects, B)).toEqual([
      { type: "swarm:unpaired", peer: "a", pairId: 1 },
    ]);
  });
});

describe("房主指令", () => {
  test("收看者送 swarm:mode／pair／unpair → FORBIDDEN", () => {
    for (const message of [
      { type: "swarm:mode", on: true, reqId: "1" },
      {
        type: "swarm:pair",
        a: "a",
        aConn: A,
        b: "b",
        bConn: B,
        liveId: 3,
        reqId: "1",
      },
      { type: "swarm:unpair", a: "a", b: "b", pairId: 1, reqId: "1" },
    ] as SwarmMessage[]) {
      const out = run(liveRoom(), "a", message);
      expect(out.state).toEqual(liveRoom());
      expect(toSelf(out.effects)).toEqual([
        { type: "ack", reqId: "1", ok: false, code: "FORBIDDEN" },
      ]);
    }
  });

  test("swarm:mode on 只在 P2P 直播中接受", () => {
    const offline = roomWith();
    const out = run(offline, "host", {
      type: "swarm:mode",
      on: true,
      reqId: "m",
    });
    expect(out.state).toBe(offline);
    expect(toSelf(out.effects)).toEqual([
      { type: "ack", reqId: "m", ok: false, code: "STREAM_NOT_LIVE" },
    ]);
    const live = roomWith({ stream: LIVE3 });
    const ok = run(live, "host", { type: "swarm:mode", on: true, reqId: "m" });
    expect(ok.state.swarm).toEqual({ on: true, nextPairId: 1, pairs: [] });
    expect(toSelf(ok.effects)).toEqual([{ type: "ack", reqId: "m", ok: true }]);
  });

  test("swarm:pair 成功：配發遞增的 pairId，ack 帶 pairId，雙方的登記連線收到 paired", () => {
    const state = liveRoom({ swarm: { on: true, nextPairId: 5, pairs: [] } });
    const out = run(state, "host", {
      type: "swarm:pair",
      a: "a",
      aConn: A,
      b: "b",
      bConn: B,
      liveId: 3,
      reqId: "p",
    });
    expect(out.state.swarm).toEqual({
      on: true,
      nextPairId: 6,
      pairs: [{ pairId: 5, a: "a", aConn: A, b: "b", bConn: B, liveId: 3 }],
    });
    expect(toSelf(out.effects)).toEqual([
      { type: "ack", reqId: "p", ok: true, pairId: 5 },
    ]);
    expect(toConn(out.effects, A)).toEqual([
      { type: "swarm:paired", peer: "b", pairId: 5 },
    ]);
    expect(toConn(out.effects, B)).toEqual([
      { type: "swarm:paired", peer: "a", pairId: 5 },
    ]);
  });

  test("同兩人重新配對：舊的撤銷並通知，新的取代", () => {
    const out = run(liveRoom(), "host", {
      type: "swarm:pair",
      a: "b",
      aConn: B,
      b: "a",
      bConn: A,
      liveId: 3,
      reqId: "p",
    });
    expect(out.state.swarm?.pairs.map((p) => p.pairId)).toEqual([2]);
    expect(toConn(out.effects, A)).toEqual([
      { type: "swarm:unpaired", peer: "b", pairId: 1 },
      { type: "swarm:paired", peer: "b", pairId: 2 },
    ]);
  });

  const pairMsg = (
    over: Partial<Extract<SwarmMessage, { type: "swarm:pair" }>> = {},
  ) =>
    ({
      type: "swarm:pair",
      a: "a",
      aConn: A,
      b: "b",
      bConn: B,
      liveId: 3,
      reqId: "p",
      ...over,
    }) as SwarmMessage;

  test.each([
    [
      "模式沒開",
      liveRoom({ swarm: { on: false, nextPairId: 2, pairs: [] } }),
      pairMsg(),
      conns(),
    ],
    [
      "延遲到達的舊 liveId（停播重開後）",
      liveRoom(),
      pairMsg({ liveId: 2 }),
      conns(),
    ],
    [
      "舊的 aConn（對方已重連）",
      liveRoom(),
      pairMsg({ aConn: "c".repeat(32) }),
      conns(),
    ],
    [
      "舊版收看端（沒宣告 swarm:hello）",
      liveRoom(),
      pairMsg(),
      conns({ b: { connId: B, swarm: false } }),
    ],
    ["配對自己", liveRoom(), pairMsg({ b: "a", bConn: A }), conns()],
    [
      "配對房主",
      liveRoom(),
      pairMsg({ b: "host", bConn: H }),
      conns({ host: { connId: H, swarm: true } }),
    ],
    [
      "對方不在房內",
      liveRoom(),
      pairMsg({ b: "ghost" }),
      conns({ ghost: { connId: B, swarm: true } }),
    ],
    ["轉發模式", liveRoom({ mode: "relay" }), pairMsg(), conns()],
  ])("swarm:pair 拒絕：%s", (_name, state, message, c) => {
    const out = run(state, "host", message, c);
    expect(out.state).toBe(state);
    expect(toSelf(out.effects)).toEqual([
      { type: "ack", reqId: "p", ok: false, code: "BAD_REQUEST" },
    ]);
    expect(out.effects.filter((e) => "connId" in e.to)).toEqual([]);
  });

  test("swarm:unpair：pairId 相符才撤銷；不符時不動但一樣回成功", () => {
    const stale = run(liveRoom(), "host", {
      type: "swarm:unpair",
      a: "a",
      b: "b",
      pairId: 9,
      reqId: "u",
    });
    expect(stale.state.swarm?.pairs).toEqual([PAIR]);
    expect(toSelf(stale.effects)).toEqual([
      { type: "ack", reqId: "u", ok: true },
    ]);
    const out = run(liveRoom(), "host", {
      type: "swarm:unpair",
      a: "b",
      b: "a",
      pairId: 1,
      reqId: "u",
    });
    expect(out.state.swarm?.pairs).toEqual([]);
    expect(toConn(out.effects, A)).toEqual([
      { type: "swarm:unpaired", peer: "b", pairId: 1 },
    ]);
    expect(toConn(out.effects, B)).toEqual([
      { type: "swarm:unpaired", peer: "a", pairId: 1 },
    ]);
  });
});

describe("收看者訊息", () => {
  test("swarm:hello：記在這條連線，並更新房主的成員資訊", () => {
    const out = run(liveRoom(), "a", { type: "swarm:hello", version: 1 });
    expect(out.effects[0]).toEqual({
      kind: "markSwarm",
      to: { conn: true },
      version: 1,
    });
    expect(out.effects[1]).toMatchObject({
      to: { memberId: "host" },
      message: { type: "room:members" },
    });
  });

  test("swarm:check：只回這條連線此刻有效的配對", () => {
    const other = { ...PAIR, pairId: 2, b: "host", bConn: H };
    const state = liveRoom({
      swarm: { on: true, nextPairId: 3, pairs: [PAIR, other] },
    });
    expect(toSelf(run(state, "b", { type: "swarm:check" }).effects)).toEqual([
      { type: "swarm:valid", pairs: [{ peer: "a", pairId: 1 }] },
    ]);
    // 舊連線送來的核對（attachment 的 connId 對不上）拿不到任何配對。
    const member = state.members.find((m) => m.memberId === "b")!;
    const stale = onSwarmMessage(
      state,
      member,
      "e".repeat(32),
      { type: "swarm:check" },
      conns(),
      online,
    );
    expect(toSelf(stale.effects)).toEqual([{ type: "swarm:valid", pairs: [] }]);
  });

  test("peer:signal 合法：送到對方登記的連線並帶 pairId（兩個方向）", () => {
    const ab = run(liveRoom(), "a", signal("b"));
    expect(toConn(ab.effects, B)).toEqual([
      {
        type: "peer:signal",
        from: "a",
        pairId: 1,
        data: { type: "offer", negotiationId: "n1", sdp: SDP },
      },
    ]);
    const ba = run(liveRoom(), "b", signal("a"));
    expect(toConn(ba.effects, A)).toHaveLength(1);
  });

  test.each([
    [
      "沒有配對",
      roomWith({
        stream: LIVE3,
        swarm: { on: true, nextPairId: 1, pairs: [] },
      }),
      "a",
      signal("b"),
      conns(),
    ],
    ["舊 pairId", liveRoom(), "a", signal("b", 7), conns()],
    ["送給配對以外的人", liveRoom(), "a", signal("host"), conns()],
    [
      "模式已關",
      liveRoom({ swarm: { on: false, nextPairId: 2, pairs: [PAIR] } }),
      "a",
      signal("b"),
      conns(),
    ],
    [
      "停播",
      liveRoom({ stream: { live: false, title: null, startedAt: null } }),
      "a",
      signal("b"),
      conns(),
    ],
    [
      "對方換了連線",
      liveRoom(),
      "a",
      signal("b"),
      conns({ b: { connId: "c".repeat(32), swarm: true } }),
    ],
    ["房主送 peer:signal", liveRoom(), "host", signal("a"), conns()],
  ])(
    "peer:signal 拒絕（同一句訊息）：%s",
    (_name, state, sender, message, c) => {
      const out = run(state, sender, message, c);
      expect(out.effects).toEqual([
        {
          kind: "send",
          to: { conn: true },
          message: {
            type: "error",
            code: "FORBIDDEN",
            message: PEER_SIGNAL_FORBIDDEN,
          },
        },
      ]);
      expect(JSON.stringify(out.effects)).not.toMatch(
        /203\.0\.113|candidate|IN IP4/,
      );
    },
  );

  test("peer:signal 從舊連線送出（connId 不符）→ FORBIDDEN", () => {
    const state = liveRoom();
    const member = state.members.find((m) => m.memberId === "a")!;
    const out = onSwarmMessage(
      state,
      member,
      "e".repeat(32),
      signal("b"),
      conns(),
      online,
    );
    expect(toSelf(out.effects)).toEqual([
      { type: "error", code: "FORBIDDEN", message: PEER_SIGNAL_FORBIDDEN },
    ]);
  });
});

describe("成員資訊與直播世代", () => {
  test("membersForHost 只給在線收看者附上 connId 與 swarm", () => {
    const members = [
      {
        memberId: "host",
        nickname: "房主",
        role: "host" as const,
        online: true,
      },
      { memberId: "a", nickname: "A", role: "member" as const, online: true },
      { memberId: "b", nickname: "B", role: "member" as const, online: false },
    ];
    const c = new Map(conns());
    c.delete("b");
    expect(membersForHost(members, c)).toEqual([
      members[0],
      { ...members[1], connId: A, swarm: true },
      members[2],
    ]);
  });

  test("停播再開播換新的 liveId；直播中更新片名不換", () => {
    let state = roomWith();
    const live = (title: string) =>
      onMessage(
        state,
        "host",
        { type: "stream:status", live: true, title },
        online,
        T0,
      );
    state = live("一").state;
    expect(state.stream.liveId).toBe(1);
    state = live("二").state;
    expect(state.stream.liveId).toBe(1);
    state = onMessage(
      state,
      "host",
      { type: "stream:status", live: false, title: null },
      online,
      T0,
    ).state;
    expect(state.stream.liveId).toBeUndefined();
    state = live("三").state;
    expect(state.stream.liveId).toBe(2);
  });

  test("swarm 訊息經 onMessage 分派時帶入 deps 的連線資訊", () => {
    const out = onMessage(liveRoom(), "a", signal("b"), online, T0, {
      conns: conns(),
      senderConn: A,
    });
    expect(toConn(out.effects, B)).toHaveLength(1);
  });
});
