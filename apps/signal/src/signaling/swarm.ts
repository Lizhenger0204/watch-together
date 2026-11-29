import type { ClientMessageOf, Member, ServerMessage } from "@project/shared";
import {
  findMember,
  hostOf,
  toMembers,
  type MemberRecord,
  type Online,
  type RoomState,
  type SwarmPair,
  type SwarmState,
} from "../room/room";
import type { Effect, Outcome, Target } from "./process";

// 收看者之間的信令與配對（docs/specs/swarm-signaling.md）。純邏輯：
// 「誰此刻用哪條連線在線」由 runtime 依休眠 WebSocket 的 attachment 提供（`Conns`）。

export type ConnInfo = { connId: string; swarm: boolean };
/** memberId → 這位成員此刻已驗證的那條連線。 */
export type Conns = ReadonlyMap<string, ConnInfo>;

export type SwarmMessage = ClientMessageOf<
  | "swarm:mode"
  | "swarm:pair"
  | "swarm:unpair"
  | "swarm:hello"
  | "swarm:check"
  | "peer:signal"
>;

export const PEER_SIGNAL_FORBIDDEN = "不能傳送信令給這位成員";

const EMPTY: SwarmState = { on: false, nextPairId: 1, pairs: [] };
const CONN: Target = { conn: true };
const send = (to: Target, message: ServerMessage): Effect => ({
  kind: "send",
  to,
  message,
});
const toConn = (connId: string): Target => ({ connId });

function isViewer(state: RoomState, memberId: string) {
  return findMember(state, memberId)?.role === "member";
}

/** 房間此刻是否允許散布：P2P 模式且正在直播。 */
function swarmAllowed(state: RoomState) {
  return state.mode === "p2p" && state.stream.live;
}

/** 這條連線此刻就是成員登記的那一條，而且宣告過 `swarm:hello`。 */
function connMatches(conns: Conns, memberId: string, connId: string) {
  const conn = conns.get(memberId);
  return conn !== undefined && conn.connId === connId && conn.swarm;
}

/** swarm-signaling.md §4「配對有效」：轉送 `peer:signal` 與回 `swarm:valid` 共用。 */
export function pairValid(state: RoomState, pair: SwarmPair, conns: Conns) {
  return (
    state.swarm?.on === true &&
    swarmAllowed(state) &&
    pair.liveId === state.stream.liveId &&
    isViewer(state, pair.a) &&
    isViewer(state, pair.b) &&
    connMatches(conns, pair.a, pair.aConn) &&
    connMatches(conns, pair.b, pair.bConn)
  );
}

/** 對配對雙方仍在線的登記連線送 `swarm:unpaired`。 */
function unpairedEffects(state: RoomState, pair: SwarmPair, conns: Conns) {
  const effects: Effect[] = [];
  const notify = (self: string, conn: string, peer: string) => {
    if (isViewer(state, self) && conns.get(self)?.connId === conn)
      effects.push(
        send(toConn(conn), {
          type: "swarm:unpaired",
          peer,
          pairId: pair.pairId,
        }),
      );
  };
  notify(pair.a, pair.aConn, pair.b);
  notify(pair.b, pair.bConn, pair.a);
  return effects;
}

/**
 * 提交前重新檢查所有配對（swarm-signaling.md §4「撤銷」）：用提交後的狀態與提交後仍在的連線，
 * 刪掉不再有效的配對；不在 P2P 直播中時 `on` 改為 false。沒有變動時回傳同一個 state。
 */
export function reconcileSwarm(state: RoomState, conns: Conns): Outcome {
  const swarm = state.swarm;
  if (!swarm) return { state, effects: [] };
  const on = swarm.on && swarmAllowed(state);
  const next = { ...swarm, on };
  const kept: SwarmPair[] = [];
  const effects: Effect[] = [];
  for (const pair of swarm.pairs) {
    if (pairValid({ ...state, swarm: next }, pair, conns)) kept.push(pair);
    else effects.push(...unpairedEffects(state, pair, conns));
  }
  if (on === swarm.on && kept.length === swarm.pairs.length)
    return { state, effects: [] };
  return { state: { ...state, swarm: { ...next, pairs: kept } }, effects };
}

/** 給房主的成員資訊：在線收看者附上目前的 `connId` 與是否宣告過 `swarm:hello`。 */
export function membersForHost(members: Member[], conns: Conns): Member[] {
  return members.map((member) => {
    const conn = conns.get(member.memberId);
    return member.role === "member" && member.online && conn
      ? { ...member, connId: conn.connId, swarm: conn.swarm }
      : member;
  });
}

function ack(
  reqId: string | undefined,
  extra: { pairId?: number } = {},
): Effect[] {
  return reqId ? [send(CONN, { type: "ack", reqId, ok: true, ...extra })] : [];
}

function reject(
  reqId: string | undefined,
  code: "BAD_REQUEST" | "STREAM_NOT_LIVE",
  message: string,
): Effect {
  return reqId
    ? send(CONN, { type: "ack", reqId, ok: false, code })
    : send(CONN, { type: "error", code, message });
}

const forbiddenSignal: Effect = send(CONN, {
  type: "error",
  code: "FORBIDDEN",
  message: PEER_SIGNAL_FORBIDDEN,
});

const samePair = (pair: SwarmPair, x: string, y: string) =>
  (pair.a === x && pair.b === y) || (pair.a === y && pair.b === x);

/**
 * 處理 `swarm:*` 與 `peer:signal`。`senderConn` 是送出這則訊息的那條連線（已驗證）。
 * 呼叫端已確認 `sender` 是本房成員；狀態有變時由 runtime 在提交前再跑一次 `reconcileSwarm`。
 */
export function onSwarmMessage(
  state: RoomState,
  sender: MemberRecord,
  senderConn: string,
  message: SwarmMessage,
  conns: Conns,
  online: Online,
): Outcome {
  const isHost = sender.role === "host";
  const reqId = "reqId" in message ? message.reqId : undefined;
  const forbidden: Outcome = {
    state,
    effects: [
      reqId
        ? send(CONN, { type: "ack", reqId, ok: false, code: "FORBIDDEN" })
        : send(CONN, {
            type: "error",
            code: "FORBIDDEN",
            message: "沒有權限執行這個操作",
          }),
    ],
  };
  const swarm = state.swarm ?? EMPTY;

  switch (message.type) {
    case "swarm:mode": {
      if (!isHost) return forbidden;
      if (message.on && !swarmAllowed(state)) {
        return {
          state,
          effects: [
            reject(reqId, "STREAM_NOT_LIVE", "只有 P2P 直播中才能開啟互相轉送"),
          ],
        };
      }
      // 關閉時配對由提交前的 reconcileSwarm 撤銷並通知雙方。
      return {
        state: { ...state, swarm: { ...swarm, on: message.on } },
        effects: ack(reqId),
      };
    }

    case "swarm:pair": {
      if (!isHost) return forbidden;
      const { a, aConn, b, bConn, liveId } = message;
      const candidate: SwarmPair = {
        pairId: swarm.nextPairId,
        a,
        aConn,
        b,
        bConn,
        liveId,
      };
      if (a === b || !pairValid(state, candidate, conns)) {
        return {
          state,
          effects: [reject(reqId, "BAD_REQUEST", "無法建立這個配對")],
        };
      }
      const replaced = swarm.pairs.filter((pair) => samePair(pair, a, b));
      const next: RoomState = {
        ...state,
        swarm: {
          ...swarm,
          nextPairId: swarm.nextPairId + 1,
          pairs: [
            ...swarm.pairs.filter((pair) => !samePair(pair, a, b)),
            candidate,
          ],
        },
      };
      return {
        state: next,
        effects: [
          ...replaced.flatMap((pair) => unpairedEffects(state, pair, conns)),
          ...ack(reqId, { pairId: candidate.pairId }),
          send(toConn(aConn), {
            type: "swarm:paired",
            peer: b,
            pairId: candidate.pairId,
          }),
          send(toConn(bConn), {
            type: "swarm:paired",
            peer: a,
            pairId: candidate.pairId,
          }),
        ],
      };
    }

    case "swarm:unpair": {
      if (!isHost) return forbidden;
      const target = swarm.pairs.find(
        (pair) =>
          pair.pairId === message.pairId &&
          samePair(pair, message.a, message.b),
      );
      // pairId 不是目前那一對就不動（延遲的撤銷不可取消新配對），一樣回成功。
      if (!target) return { state, effects: ack(reqId) };
      return {
        state: {
          ...state,
          swarm: {
            ...swarm,
            pairs: swarm.pairs.filter((pair) => pair !== target),
          },
        },
        effects: [...ack(reqId), ...unpairedEffects(state, target, conns)],
      };
    }

    case "swarm:hello": {
      if (isHost) return { state, effects: [] };
      const host = hostOf(state);
      return {
        state,
        effects: [
          { kind: "markSwarm", to: CONN, version: message.version },
          ...(host && online.has(host.memberId)
            ? [
                send(
                  { memberId: host.memberId },
                  { type: "room:members", members: toMembers(state, online) },
                ),
              ]
            : []),
        ],
      };
    }

    case "swarm:check": {
      if (isHost) return forbidden;
      const pairs = swarm.pairs
        .filter(
          (pair) =>
            ((pair.a === sender.memberId && pair.aConn === senderConn) ||
              (pair.b === sender.memberId && pair.bConn === senderConn)) &&
            pairValid(state, pair, conns),
        )
        .map((pair) => ({
          peer: pair.a === sender.memberId ? pair.b : pair.a,
          pairId: pair.pairId,
        }));
      return { state, effects: [send(CONN, { type: "swarm:valid", pairs })] };
    }

    case "peer:signal": {
      const pair = swarm.pairs.find((p) => p.pairId === message.pairId);
      const self = sender.memberId;
      const fromA =
        pair?.a === self && pair.aConn === senderConn && pair.b === message.to;
      const fromB =
        pair?.b === self && pair.bConn === senderConn && pair.a === message.to;
      if (
        isHost ||
        !pair ||
        !(fromA || fromB) ||
        !pairValid(state, pair, conns)
      )
        return { state, effects: [forbiddenSignal] };
      return {
        state,
        effects: [
          send(toConn(fromA ? pair.bConn : pair.aConn), {
            type: "peer:signal",
            from: self,
            pairId: pair.pairId,
            data: message.data,
          }),
        ],
      };
    }
  }
}
