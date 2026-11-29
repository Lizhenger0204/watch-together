import { expect, type Page } from "@playwright/test";
import { postJoin } from "./join-room";

// T-146 E2E：在頁面裡直接開 WebSocket，扮演房主與收看者（瀏覽器端的散布要到 T-147 才有）。

type Msg = { type: string; [key: string]: unknown };

declare global {
  interface Window {
    __sw: {
      open(name: string, roomId: string, token: string | null): Promise<void>;
      send(name: string, message: unknown): void;
      next(name: string, type: string): Promise<Msg>;
      has(name: string, type: string): boolean;
      closed(name: string): Promise<number>;
      close(name: string): void;
    };
  }
}

/** 在頁面裡裝上多條具名 WebSocket 的收發工具。 */
export async function installSwarmClient(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    type Sock = {
      ws: WebSocket;
      inbox: Msg[];
      closed: number | null;
      wake: Array<() => void>;
    };
    const socks: Record<string, Sock> = {};
    const wait = (s: Sock) =>
      new Promise<void>((resolve) => s.wake.push(resolve));
    window.__sw = {
      async open(name, roomId, token) {
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(
          `${protocol}//${location.host}/api/rooms/${roomId}/ws`,
        );
        const sock: Sock = { ws, inbox: [], closed: null, wake: [] };
        socks[name] = sock;
        const flush = () => sock.wake.splice(0).forEach((w) => w());
        ws.onmessage = (event) => {
          sock.inbox.push(JSON.parse(event.data as string) as Msg);
          flush();
        };
        ws.onclose = (event) => {
          sock.closed = event.code;
          flush();
        };
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = () => reject(new Error("WebSocket 連線失敗"));
        });
        if (token === null) return;
        const health = (await (await fetch("/api/health")).json()) as {
          protocolVersion: number;
        };
        ws.send(
          JSON.stringify({
            type: "auth",
            token,
            protocolVersion: health.protocolVersion,
          }),
        );
      },
      send(name, message) {
        socks[name]!.ws.send(JSON.stringify(message));
      },
      async next(name, type) {
        const s = socks[name]!;
        for (;;) {
          const i = s.inbox.findIndex((m) => m.type === type);
          if (i >= 0) return s.inbox.splice(i, 1)[0]!;
          if (s.closed !== null)
            throw new Error(`${name} 已關閉（${s.closed}），沒有收到 ${type}`);
          await wait(s);
        }
      },
      has(name, type) {
        return socks[name]!.inbox.some((m) => m.type === type);
      },
      async closed(name) {
        const s = socks[name]!;
        while (s.closed === null) await wait(s);
        return s.closed;
      },
      close(name) {
        socks[name]!.ws.close(1000);
      },
    };
  });
  return client(page);
}

function client(page: Page) {
  /** 取出這條連線下一則指定 type 的訊息；`T` 只是給呼叫端的型別標註。 */
  const next = <T = Msg>(name: string, type: string) =>
    page.evaluate(
      ([n, t]) => window.__sw.next(n!, t!),
      [name, type],
    ) as Promise<T>;
  return {
    async open(name: string, roomId: string, token: string | null) {
      await page.evaluate(([n, r, t]) => window.__sw.open(n!, r!, t ?? null), [
        name,
        roomId,
        token,
      ] as const);
      if (token !== null) await next(name, "room:snapshot");
    },
    send: (name: string, message: unknown) =>
      page.evaluate(([n, m]) => window.__sw.send(n as string, m), [
        name,
        message,
      ] as const),
    next,
    has: (name: string, type: string) =>
      page.evaluate(([n, t]) => window.__sw.has(n!, t!), [name, type]),
    closed: (name: string) => page.evaluate((n) => window.__sw.closed(n), name),
    close: (name: string) => page.evaluate((n) => window.__sw.close(n), name),
  };
}

export type SwarmClient = Awaited<ReturnType<typeof installSwarmClient>>;

export async function createRoomApi(page: Page) {
  const res = await page.request.post("/api/rooms", {
    data: { nickname: "散布房主" },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as {
    roomId: string;
    inviteCode: string;
    hostToken: string;
    memberId: string;
  };
}

export async function joinApi(
  page: Page,
  inviteCode: string,
  nickname: string,
) {
  const res = await postJoin(page, { inviteCode, nickname });
  expect(res.status()).toBe(200);
  return (await res.json()) as { memberToken: string; memberId: string };
}

const SDP =
  "v=0\r\nc=IN IP4 203.0.113.7\r\na=candidate:1 1 udp 1 203.0.113.7 9 typ srflx";

export const offer = (to: string, pairId: number) => ({
  type: "peer:signal",
  to,
  pairId,
  data: { type: "offer", negotiationId: "n1", sdp: SDP },
});

/** from → to 的 peer:signal 被擋：送方收到統一的 FORBIDDEN，收方往返一次 ping 後沒收到。 */
export async function expectBlocked(
  sw: SwarmClient,
  from: string,
  to: string,
  toId: string,
  pairId: number,
) {
  await sw.send(from, offer(toId, pairId));
  const error = await sw.next(from, "error");
  expect(error).toEqual({
    type: "error",
    code: "FORBIDDEN",
    message: "不能傳送信令給這位成員",
  });
  expect(JSON.stringify(error)).not.toMatch(/203\.0\.113|candidate|IN IP4/);
  await sw.send(to, { type: "ping" });
  await sw.next(to, "pong");
  expect(await sw.has(to, "peer:signal")).toBe(false);
}
