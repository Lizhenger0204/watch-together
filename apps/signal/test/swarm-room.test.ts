import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import type { Attachment } from "../src/runtime/workers/room-sockets";
import {
  connect,
  createRoom,
  hostSocket,
  joinRoom,
  post,
} from "./room-fixture";

// swarm-signaling.md／ADR 0007 附錄 G §4 #5：用真的 Durable Object 驗證配對、轉送與每一種撤銷。
// 屏障之後的標記訊息：送方收到 FORBIDDEN，另一端在 ping／pong 往返後也沒有收到 peer:signal。

type Socket = Awaited<ReturnType<typeof connect>>;
const SDP =
  "v=0\r\nc=IN IP4 203.0.113.7\r\na=candidate:1 1 udp 1 203.0.113.7 9 typ srflx";

async function viewerSocket(roomId: string, token: string, hello = true) {
  const socket = await connect(roomId);
  socket.auth(token);
  await socket.next("room:snapshot");
  if (hello) socket.send({ type: "swarm:hello", version: 1 });
  return socket;
}

async function setup({ helloB = true } = {}) {
  const room = await createRoom();
  const joinA = await joinRoom(room.inviteCode, "甲");
  const joinB = await joinRoom(room.inviteCode, "乙");
  const host = await hostSocket(room);
  host.send({
    type: "stream:status",
    live: true,
    title: "電影",
    reqId: "live",
  });
  const liveAck = await host.next("ack");
  if (!liveAck.ok || !liveAck.liveId) throw new Error("開播失敗");
  const a = await viewerSocket(room.roomId, joinA.memberToken);
  const b = await viewerSocket(room.roomId, joinB.memberToken, helloB);
  // 等房主看到兩人的連線（宣告 hello 的會再收到一次 room:members）。
  const conns = await membersOnHost(host, helloB ? 2 : 1);
  host.send({ type: "swarm:mode", on: true, reqId: "mode" });
  expect(await host.next("ack")).toMatchObject({ reqId: "mode", ok: true });
  return {
    room,
    host,
    a,
    b,
    ids: { a: joinA.memberId, b: joinB.memberId },
    tokens: { a: joinA.memberToken, b: joinB.memberToken },
    conns: { a: conns.get(joinA.memberId)!, b: conns.get(joinB.memberId)! },
    liveId: liveAck.liveId,
  };
}

/** 讀房主的 room:members，直到有 `swarmCount` 位收看者宣告過 hello；回傳 memberId → connId。 */
async function membersOnHost(host: Socket, swarmCount: number) {
  for (;;) {
    const { members } = await host.next("room:members");
    const viewers = members.filter((m) => m.role === "member" && m.online);
    if (
      viewers.filter((m) => m.swarm).length >= swarmCount &&
      viewers.length >= 2
    )
      return new Map(viewers.map((m) => [m.memberId, m.connId!]));
  }
}

async function pair(s: Awaited<ReturnType<typeof setup>>, reqId = "pair") {
  s.host.send({
    type: "swarm:pair",
    a: s.ids.a,
    aConn: s.conns.a,
    b: s.ids.b,
    bConn: s.conns.b,
    liveId: s.liveId,
    reqId,
  });
  const ack = await s.host.next("ack");
  if (!ack.ok || !ack.pairId)
    throw new Error(`配對失敗：${JSON.stringify(ack)}`);
  expect(await s.a.next("swarm:paired")).toEqual({
    type: "swarm:paired",
    peer: s.ids.b,
    pairId: ack.pairId,
  });
  expect(await s.b.next("swarm:paired")).toMatchObject({ peer: s.ids.a });
  return ack.pairId;
}

const offer = (to: string, pairId: number) => ({
  type: "peer:signal",
  to,
  pairId,
  data: { type: "offer", negotiationId: "n1", sdp: SDP },
});

/** 確認 from → to 的 peer:signal 被擋：送方收到統一的 FORBIDDEN，收方往返一次 ping 後沒有收到。 */
async function expectBlocked(
  from: Socket,
  to: Socket,
  toId: string,
  pairId: number,
) {
  from.send(offer(toId, pairId));
  const error = await from.next("error");
  expect(error).toEqual({
    type: "error",
    code: "FORBIDDEN",
    message: "不能傳送信令給這位成員",
  });
  expect(JSON.stringify(error)).not.toMatch(/203\.0\.113|candidate|IN IP4/);
  to.send({ type: "ping" });
  await to.next("pong");
  expect(to.has("peer:signal")).toBe(false);
}

async function expectBothBlocked(
  s: Awaited<ReturnType<typeof setup>>,
  pairId: number,
) {
  await expectBlocked(s.a, s.b, s.ids.b, pairId);
  await expectBlocked(s.b, s.a, s.ids.a, pairId);
}

describe("收看者之間的信令（T-146）", () => {
  test("(a) 合法配對：兩人互相收得到 SDP 與 candidate，帶 pairId；房主的成員資訊才有 connId", async () => {
    const s = await setup();
    expect(s.conns.a).toMatch(/^[0-9a-f]{32}$/);
    expect(s.conns.a).not.toBe(s.conns.b);
    const pairId = await pair(s);
    s.a.send(offer(s.ids.b, pairId));
    expect(await s.b.next("peer:signal")).toEqual({
      type: "peer:signal",
      from: s.ids.a,
      pairId,
      data: { type: "offer", negotiationId: "n1", sdp: SDP },
    });
    const candidate = {
      type: "peer:signal",
      to: s.ids.a,
      pairId,
      data: {
        type: "ice",
        negotiationId: "n1",
        candidate: {
          candidate: "candidate:1 1 udp 1 198.51.100.2 9 typ srflx",
        },
      },
    };
    s.b.send(candidate);
    expect(await s.a.next("peer:signal")).toMatchObject({
      from: s.ids.b,
      pairId,
    });
    // swarm:check 回這條連線此刻有效的配對。
    s.b.send({ type: "swarm:check" });
    expect(await s.b.next("swarm:valid")).toEqual({
      type: "swarm:valid",
      pairs: [{ peer: s.ids.a, pairId }],
    });
    // 收看者看到的成員資訊沒有 connId。
    const c = await viewerSocket(
      s.room.roomId,
      (await joinRoom(s.room.inviteCode, "丙")).memberToken,
      false,
    );
    const { members } = await s.a.next("room:members");
    expect(
      members.every((m) => m.connId === undefined && m.swarm === undefined),
    ).toBe(true);
    c.close();
  });

  test("(b) 未配對：peer:signal 一律 FORBIDDEN，對方收不到", async () => {
    const s = await setup();
    await expectBothBlocked(s, 1);
  });

  test("(c) 只連 WebSocket 尚未 auth 就送 peer:signal：4400 關閉", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const raw = await connect(s.room.roomId);
    raw.send(offer(s.ids.a, pairId));
    expect(await raw.closedWith()).toBe(4400);
    s.a.send({ type: "ping" });
    await s.a.next("pong");
    expect(s.a.has("peer:signal")).toBe(false);
  });

  test("(d) 別房或無效的 token：4401 關閉", async () => {
    const s = await setup();
    await pair(s);
    const other = await createRoom();
    const raw = await connect(s.room.roomId);
    raw.auth(other.hostToken);
    expect(await raw.closedWith()).toBe(4401);
  });

  test("(e) 舊連線被新分頁取代：舊配對撤銷，舊連線與新連線都不能沿用", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const a2 = await viewerSocket(s.room.roomId, s.tokens.a);
    expect(await s.a.closedWith()).toBe(4000);
    expect(await s.b.next("swarm:unpaired")).toEqual({
      type: "swarm:unpaired",
      peer: s.ids.a,
      pairId,
    });
    await expectBlocked(a2, s.b, s.ids.b, pairId);
    await expectBlocked(s.b, a2, s.ids.a, pairId);
  });

  test("(f) 舊 pairId：撤銷後、撤銷再配對後都不能用", async () => {
    const s = await setup();
    const first = await pair(s);
    s.host.send({
      type: "swarm:unpair",
      a: s.ids.a,
      b: s.ids.b,
      pairId: first,
      reqId: "u",
    });
    expect(await s.host.next("ack")).toMatchObject({ reqId: "u", ok: true });
    expect(await s.a.next("swarm:unpaired")).toMatchObject({ pairId: first });
    expect(await s.b.next("swarm:unpaired")).toMatchObject({ pairId: first });
    await expectBothBlocked(s, first);
    const second = await pair(s, "pair2");
    expect(second).toBeGreaterThan(first);
    await expectBothBlocked(s, first);
    // 延遲到達的舊撤銷不會取消新配對。
    s.host.send({
      type: "swarm:unpair",
      a: s.ids.a,
      b: s.ids.b,
      pairId: first,
      reqId: "u2",
    });
    expect(await s.host.next("ack")).toMatchObject({ reqId: "u2", ok: true });
    s.a.send(offer(s.ids.b, second));
    expect(await s.b.next("peer:signal")).toMatchObject({ pairId: second });
  });

  test("(g) 停播重開後，延遲到達的舊 swarm:pair 不建立配對；停播本身撤銷配對", async () => {
    const s = await setup();
    const pairId = await pair(s);
    s.host.send({
      type: "stream:status",
      live: false,
      title: null,
      reqId: "stop",
    });
    expect(await s.host.next("ack")).toMatchObject({ reqId: "stop", ok: true });
    expect(await s.a.next("swarm:unpaired")).toMatchObject({ pairId });
    await expectBothBlocked(s, pairId);
    s.host.send({
      type: "stream:status",
      live: true,
      title: "電影",
      reqId: "live2",
    });
    const ack = await s.host.next("ack");
    expect(ack).toMatchObject({ ok: true, liveId: s.liveId + 1 });
    // 重新開播後模式要重開。
    s.host.send({ type: "swarm:mode", on: true, reqId: "mode2" });
    expect(await s.host.next("ack")).toMatchObject({ ok: true });
    s.host.send({
      type: "swarm:pair",
      a: s.ids.a,
      aConn: s.conns.a,
      b: s.ids.b,
      bConn: s.conns.b,
      liveId: s.liveId,
      reqId: "late",
    });
    expect(await s.host.next("ack")).toEqual({
      type: "ack",
      reqId: "late",
      ok: false,
      code: "BAD_REQUEST",
    });
    expect(s.a.has("swarm:paired")).toBe(false);
  });

  test("(g2) 舊版收看端（沒宣告 swarm:hello）不被配對、收不到 peer:signal，照常收到房主的 signal", async () => {
    const s = await setup({ helloB: false });
    s.host.send({
      type: "swarm:pair",
      a: s.ids.a,
      aConn: s.conns.a,
      b: s.ids.b,
      bConn: s.conns.b,
      liveId: s.liveId,
      reqId: "p",
    });
    expect(await s.host.next("ack")).toMatchObject({
      ok: false,
      code: "BAD_REQUEST",
    });
    await expectBlocked(s.a, s.b, s.ids.b, 1);
    s.host.send({
      type: "signal",
      to: s.ids.b,
      data: { type: "offer", negotiationId: "h1", sdp: SDP },
    });
    expect(await s.b.next("signal")).toMatchObject({ from: s.room.memberId });
  });

  test("(h) 離開：204 之後兩個方向都不再轉送", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const res = await post(
      `/api/rooms/${s.room.roomId}/leave`,
      undefined,
      s.tokens.b,
    );
    expect(res.status).toBe(204);
    expect(await s.a.next("swarm:unpaired")).toMatchObject({
      peer: s.ids.b,
      pairId,
    });
    await expectBlocked(s.a, s.host, s.ids.b, pairId);
  });

  test("(i) 被踢出：ack 之後兩個方向都不再轉送", async () => {
    const s = await setup();
    const pairId = await pair(s);
    s.host.send({ type: "room:kick", memberId: s.ids.a, reqId: "kick" });
    expect(await s.host.next("ack")).toMatchObject({ reqId: "kick", ok: true });
    expect(await s.b.next("swarm:unpaired")).toMatchObject({
      peer: s.ids.a,
      pairId,
    });
    await expectBlocked(s.b, s.host, s.ids.a, pairId);
  });

  test("(j) 舊邀請碼：換碼後不能進房，也就拿不到任何配對", async () => {
    const s = await setup();
    await pair(s);
    const res = await post(
      `/api/rooms/${s.room.roomId}/invite-code`,
      undefined,
      s.room.hostToken,
    );
    expect(res.status).toBe(200);
    const join = await post("/api/rooms/join", {
      inviteCode: s.room.inviteCode,
      nickname: "外人",
    });
    expect(join.status).toBe(404);
  });

  test.each([
    ["關閉散布", { type: "swarm:mode", on: false }],
    ["切到轉發", { type: "room:update", mode: "relay" }],
  ])("%s：ack 之後撤銷並不再轉送", async (_name, command) => {
    const s = await setup();
    const pairId = await pair(s);
    s.host.send({ ...command, reqId: "cmd" });
    expect(await s.host.next("ack")).toMatchObject({ reqId: "cmd", ok: true });
    expect(await s.a.next("swarm:unpaired")).toMatchObject({ pairId });
    expect(await s.b.next("swarm:unpaired")).toMatchObject({ pairId });
    await expectBothBlocked(s, pairId);
  });

  test("房主指令只有房主能送；收看者送 swarm:pair 回 FORBIDDEN", async () => {
    const s = await setup();
    s.a.send({
      type: "swarm:pair",
      a: s.ids.a,
      aConn: s.conns.a,
      b: s.ids.b,
      bConn: s.conns.b,
      liveId: s.liveId,
      reqId: "evil",
    });
    expect(await s.a.next("ack")).toMatchObject({
      reqId: "evil",
      ok: false,
      code: "FORBIDDEN",
    });
    await expectBothBlocked(s, 1);
  });
});

describe("無法從瀏覽器得知提交時點的撤銷（伺服器測試）", () => {
  test("正常關閉：對方收到 unpaired，之後不再轉送", async () => {
    const s = await setup();
    const pairId = await pair(s);
    s.a.close();
    expect(await s.b.next("swarm:unpaired")).toEqual({
      type: "swarm:unpaired",
      peer: s.ids.a,
      pairId,
    });
    await expectBlocked(s.b, s.host, s.ids.a, pairId);
  });

  test("WebSocket 錯誤：同一筆交易撤銷", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const stub = env.ROOM.getByName(s.room.roomId);
    await runInDurableObject(stub, async (instance, state) => {
      const ws = state
        .getWebSockets()
        .find(
          (w) => (w.deserializeAttachment() as Attachment).memberId === s.ids.a,
        )!;
      await instance.webSocketError(ws);
      const saved = await state.storage.get<{ swarm?: { pairs: unknown[] } }>(
        "state",
      );
      expect(saved?.swarm?.pairs).toEqual([]);
    });
    expect(await s.b.next("swarm:unpaired")).toMatchObject({ pairId });
    await expectBlocked(s.b, s.host, s.ids.a, pairId);
  });

  test("心跳逾時（4410）：同一筆交易撤銷", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const stub = env.ROOM.getByName(s.room.roomId);
    await runInDurableObject(stub, async (instance, state) => {
      const ws = state
        .getWebSockets()
        .find(
          (w) => (w.deserializeAttachment() as Attachment).memberId === s.ids.a,
        )!;
      const attachment = ws.deserializeAttachment() as Attachment;
      ws.serializeAttachment({
        ...attachment,
        lastActivityAt: 0,
      } satisfies Attachment);
      await instance.alarm();
      const saved = await state.storage.get<{ swarm?: { pairs: unknown[] } }>(
        "state",
      );
      expect(saved?.swarm?.pairs).toEqual([]);
    });
    expect(await s.a.closedWith()).toBe(4410);
    expect(await s.b.next("swarm:unpaired")).toMatchObject({ pairId });
  });

  test("房主重新連線：撤銷全部配對，模式關閉", async () => {
    const s = await setup();
    const pairId = await pair(s);
    const host2 = await hostSocket(s.room);
    expect(await s.host.closedWith()).toBe(4000);
    expect(await s.a.next("swarm:unpaired")).toMatchObject({ pairId });
    expect(await s.b.next("swarm:unpaired")).toMatchObject({ pairId });
    await expectBothBlocked(s, pairId);
    const stub = env.ROOM.getByName(s.room.roomId);
    const saved = await runInDurableObject(stub, (_i, state) =>
      state.storage.get<{ swarm?: { on: boolean; pairs: unknown[] } }>("state"),
    );
    expect(saved?.swarm).toMatchObject({ on: false, pairs: [] });
    host2.close();
  });
});
