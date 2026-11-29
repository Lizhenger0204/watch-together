import type { ConnInfo } from "../../signaling/swarm";
import { attachmentOf, isOpenSocket, type Attachment } from "./room-sockets";

// 收看者之間配對的 runtime 部分（swarm-signaling.md）：連線 ID 存在休眠 WebSocket 的 attachment。

/** 128 位元隨機值，32 個小寫十六進位字元。 */
export function generateConnId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 每位成員此刻已驗證的那條連線。`exclude`：正在關閉的連線；
 * `accepted`：剛通過驗證、還沒接上的連線（同一成員的其他連線即將被取代，不算）。
 */
export function connsOf(
  ctx: DurableObjectState,
  {
    exclude,
    accepted,
  }: {
    exclude?: WebSocket;
    accepted?: { ws: WebSocket; memberId: string; connId: string };
  } = {},
): Map<string, ConnInfo> {
  const conns = new Map<string, ConnInfo>();
  if (accepted)
    conns.set(accepted.memberId, { connId: accepted.connId, swarm: false });
  for (const ws of ctx.getWebSockets()) {
    if (ws === exclude || ws === accepted?.ws || !isOpenSocket(ws)) continue;
    const attachment = attachmentOf(ws);
    const memberId = attachment?.memberId;
    if (!memberId || !attachment.connId) continue;
    if (memberId === accepted?.memberId) continue;
    conns.set(memberId, {
      connId: attachment.connId,
      swarm: (attachment.swarm ?? 0) >= 1,
    });
  }
  return conns;
}

/** 配對紀錄裡登記的那條連線（不是這位成員目前的任一連線）。 */
export function socketsOfConn(ctx: DurableObjectState, connId: string) {
  return ctx.getWebSockets().filter((ws) => {
    const attachment = attachmentOf(ws);
    return attachment?.memberId != null && attachment.connId === connId;
  });
}

/** 記下這條連線宣告過 `swarm:hello`。 */
export function markSwarm(ws: WebSocket, version: number) {
  const attachment = attachmentOf(ws);
  if (!attachment || attachment.memberId === null) return;
  ws.serializeAttachment({
    ...attachment,
    swarm: version,
  } satisfies Attachment);
}
