import { expect, test, type Page } from "@playwright/test";
import { postJoin } from "./join-room";
import {
  createRoomApi,
  expectBlocked,
  installSwarmClient,
  joinApi,
  offer,
  type SwarmClient,
} from "./swarm-client";

// T-146（ADR 0007 附錄 G §4 #5）：收看者之間的信令。屏障以 ack／204 為準；
// 斷線、被取代、房主重連等無法從瀏覽器得知提交時點的，見 apps/signal/test/swarm-room.test.ts。

test.beforeEach(() => {
  test.setTimeout(120_000);
});

type Room = Awaited<ReturnType<typeof setup>>;

async function setup(
  page: Page,
  viewers: Array<{ name: string; hello: boolean }>,
) {
  const sw = await installSwarmClient(page);
  const room = await createRoomApi(page);
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  for (const v of viewers) {
    const joined = await joinApi(page, room.inviteCode, v.name);
    ids[v.name] = joined.memberId;
    tokens[v.name] = joined.memberToken;
  }
  await sw.open("host", room.roomId, room.hostToken);
  await sw.send("host", {
    type: "stream:status",
    live: true,
    title: "電影",
    reqId: "live",
  });
  const live = (await sw.next("host", "ack")) as {
    ok: boolean;
    liveId?: number;
  };
  expect(live).toMatchObject({ ok: true, liveId: expect.any(Number) });
  for (const v of viewers) {
    await sw.open(v.name, room.roomId, tokens[v.name]!);
    if (v.hello) await sw.send(v.name, { type: "swarm:hello", version: 1 });
  }
  const conns = await hostConns(sw, viewers);
  await sw.send("host", { type: "swarm:mode", on: true, reqId: "mode" });
  expect(await sw.next("host", "ack")).toMatchObject({ ok: true });
  return { sw, room, ids, tokens, conns, liveId: live.liveId! };
}

/** 讀房主的 room:members，直到每位收看者都在線、宣告過 hello 的也已標記。 */
async function hostConns(
  sw: SwarmClient,
  viewers: Array<{ name: string; hello: boolean }>,
) {
  for (;;) {
    const { members } = (await sw.next("host", "room:members")) as {
      members: Array<{
        nickname: string;
        online: boolean;
        connId?: string;
        swarm?: boolean;
      }>;
    };
    const ready = viewers.every((v) => {
      const m = members.find((x) => x.nickname === v.name);
      return m?.online && m.connId && m.swarm === v.hello;
    });
    if (ready)
      return Object.fromEntries(
        members.map((m) => [m.nickname, m.connId ?? ""]),
      );
  }
}

async function pair(r: Room, x: string, y: string, reqId = `pair-${x}-${y}`) {
  await r.sw.send("host", {
    type: "swarm:pair",
    a: r.ids[x],
    aConn: r.conns[x],
    b: r.ids[y],
    bConn: r.conns[y],
    liveId: r.liveId,
    reqId,
  });
  const ack = (await r.sw.next("host", "ack")) as {
    ok: boolean;
    pairId?: number;
  };
  expect(ack).toMatchObject({ ok: true, pairId: expect.any(Number) });
  expect(await r.sw.next(x, "swarm:paired")).toEqual({
    type: "swarm:paired",
    peer: r.ids[y],
    pairId: ack.pairId,
  });
  expect(await r.sw.next(y, "swarm:paired")).toMatchObject({ peer: r.ids[x] });
  return ack.pairId!;
}

const blockedBoth = async (r: Room, x: string, y: string, pairId: number) => {
  await expectBlocked(r.sw, x, y, r.ids[y]!, pairId);
  await expectBlocked(r.sw, y, x, r.ids[x]!, pairId);
};

test("合法配對收得到 SDP／candidate；未配對、未驗證、無效 token、舊 pairId、舊連線、舊版收看端都收不到", async ({
  page,
}) => {
  const r = await setup(page, [
    { name: "甲", hello: true },
    { name: "乙", hello: true },
    { name: "丙", hello: false },
  ]);
  const { sw } = r;

  // (a) 合法配對：兩個方向都收得到，帶 pairId。
  const first = await pair(r, "甲", "乙");
  await sw.send("甲", offer(r.ids["乙"]!, first));
  expect(await sw.next("乙", "peer:signal")).toMatchObject({
    from: r.ids["甲"],
    pairId: first,
  });
  await sw.send("乙", {
    type: "peer:signal",
    to: r.ids["甲"],
    pairId: first,
    data: {
      type: "ice",
      negotiationId: "n1",
      candidate: { candidate: "candidate:1 1 udp 1 198.51.100.2 9 typ srflx" },
    },
  });
  expect(await sw.next("甲", "peer:signal")).toMatchObject({
    from: r.ids["乙"],
    pairId: first,
  });
  await sw.send("乙", { type: "swarm:check" });
  expect(await sw.next("乙", "swarm:valid")).toEqual({
    type: "swarm:valid",
    pairs: [{ peer: r.ids["甲"], pairId: first }],
  });

  // (b) 未配對。
  await expectBlocked(sw, "甲", "丙", r.ids["丙"]!, first);

  // (g2) 舊版收看端（沒宣告 hello）不被配對。
  await sw.send("host", {
    type: "swarm:pair",
    a: r.ids["甲"],
    aConn: r.conns["甲"],
    b: r.ids["丙"],
    bConn: r.conns["丙"],
    liveId: r.liveId,
    reqId: "old",
  });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "old",
    ok: false,
  });
  expect(await sw.has("丙", "swarm:paired")).toBe(false);

  // (c) 只連 WebSocket 尚未 auth；(d) 別房或無效的 token。
  await sw.open("raw", r.room.roomId, null);
  await sw.send("raw", offer(r.ids["甲"]!, first));
  expect(await sw.closed("raw")).toBe(4400);
  const other = await createRoomApi(page);
  await sw.open("stranger", r.room.roomId, other.hostToken).catch(() => {});
  expect(await sw.closed("stranger")).toBe(4401);
  await sw.send("甲", { type: "ping" });
  await sw.next("甲", "pong");
  expect(await sw.has("甲", "peer:signal")).toBe(false);

  // (f) 舊 pairId：撤銷後、撤銷再配對後都不能用。
  await sw.send("host", {
    type: "swarm:unpair",
    a: r.ids["甲"],
    b: r.ids["乙"],
    pairId: first,
    reqId: "u",
  });
  expect(await sw.next("host", "ack")).toMatchObject({ reqId: "u", ok: true });
  for (const name of ["甲", "乙"])
    expect(await sw.next(name, "swarm:unpaired")).toMatchObject({
      pairId: first,
    });
  await blockedBoth(r, "甲", "乙", first);
  const second = await pair(r, "甲", "乙", "again");
  await blockedBoth(r, "甲", "乙", first);

  // (e) 舊連線被新分頁取代：舊配對撤銷，新連線也不能沿用。
  await sw.open("甲2", r.room.roomId, r.tokens["甲"]!);
  expect(await sw.closed("甲")).toBe(4000);
  expect(await sw.next("乙", "swarm:unpaired")).toMatchObject({
    peer: r.ids["甲"],
    pairId: second,
  });
  await expectBlocked(sw, "乙", "甲2", r.ids["甲"]!, second);
  await expectBlocked(sw, "甲2", "乙", r.ids["乙"]!, second);
});

test("被踢出（ack）與離開（204）之後兩個方向都不再轉送", async ({ page }) => {
  const r = await setup(page, [
    { name: "甲", hello: true },
    { name: "乙", hello: true },
    { name: "丙", hello: true },
  ]);
  const { sw } = r;

  // (i) 被踢出。
  const ab = await pair(r, "甲", "乙");
  await sw.send("host", {
    type: "room:kick",
    memberId: r.ids["甲"],
    reqId: "kick",
  });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "kick",
    ok: true,
  });
  expect(await sw.next("乙", "swarm:unpaired")).toMatchObject({
    peer: r.ids["甲"],
    pairId: ab,
  });
  await expectBlocked(sw, "乙", "host", r.ids["甲"]!, ab);

  // (h) 離開。
  const bc = await pair(r, "乙", "丙");
  const left = await page.request.post(`/api/rooms/${r.room.roomId}/leave`, {
    headers: { Authorization: `Bearer ${r.tokens["丙"]}` },
  });
  expect(left.status()).toBe(204);
  expect(await sw.next("乙", "swarm:unpaired")).toMatchObject({
    peer: r.ids["丙"],
    pairId: bc,
  });
  await expectBlocked(sw, "乙", "host", r.ids["丙"]!, bc);
});

test("關閉散布、停播、切到轉發都撤銷；停播重開後延遲的舊 swarm:pair 無效；舊邀請碼不能進房", async ({
  page,
}) => {
  const r = await setup(page, [
    { name: "甲", hello: true },
    { name: "乙", hello: true },
  ]);
  const { sw } = r;
  const unpairedBoth = async (pairId: number) => {
    expect(await sw.next("甲", "swarm:unpaired")).toMatchObject({ pairId });
    expect(await sw.next("乙", "swarm:unpaired")).toMatchObject({ pairId });
    await blockedBoth(r, "甲", "乙", pairId);
  };

  // 關閉散布。
  let pairId = await pair(r, "甲", "乙");
  await sw.send("host", { type: "swarm:mode", on: false, reqId: "off" });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "off",
    ok: true,
  });
  await unpairedBoth(pairId);

  // 停播；重開後 (g) 延遲到達、帶舊 liveId 的 swarm:pair 不建立配對。
  await sw.send("host", { type: "swarm:mode", on: true, reqId: "on" });
  expect(await sw.next("host", "ack")).toMatchObject({ ok: true });
  pairId = await pair(r, "甲", "乙", "p2");
  await sw.send("host", {
    type: "stream:status",
    live: false,
    title: null,
    reqId: "stop",
  });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "stop",
    ok: true,
  });
  await unpairedBoth(pairId);
  await sw.send("host", {
    type: "stream:status",
    live: true,
    title: "電影",
    reqId: "live2",
  });
  const live2 = await sw.next<{ liveId: number }>("host", "ack");
  expect(live2.liveId).toBeGreaterThan(r.liveId);
  await sw.send("host", { type: "swarm:mode", on: true, reqId: "on2" });
  expect(await sw.next("host", "ack")).toMatchObject({ ok: true });
  await sw.send("host", {
    type: "swarm:pair",
    a: r.ids["甲"],
    aConn: r.conns["甲"],
    b: r.ids["乙"],
    bConn: r.conns["乙"],
    liveId: r.liveId,
    reqId: "late",
  });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "late",
    ok: false,
  });

  // 切到轉發。
  // 新世代要用新的 liveId 配對。
  r.liveId = live2.liveId;
  pairId = await pair(r, "甲", "乙", "p3");
  await sw.send("host", { type: "room:update", mode: "relay", reqId: "relay" });
  expect(await sw.next("host", "ack")).toMatchObject({
    reqId: "relay",
    ok: true,
  });
  await unpairedBoth(pairId);

  // (j) 舊邀請碼。
  const rotated = await page.request.post(
    `/api/rooms/${r.room.roomId}/invite-code`,
    {
      headers: { Authorization: `Bearer ${r.room.hostToken}` },
    },
  );
  expect(rotated.status()).toBe(200);
  const stale = await postJoin(page, {
    inviteCode: r.room.inviteCode,
    nickname: "外人",
  });
  expect(stale.status()).toBe(404);
});
