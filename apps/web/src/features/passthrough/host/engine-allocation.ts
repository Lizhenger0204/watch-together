/**
 * 房主端原片直送的預算席位配置與中繼解析度標示（附錄 C §5、附錄 H）：
 * 從 `engine.ts` 拆出的純函式，方便獨立閱讀與維護。
 */
import { sentVideoHeight } from "@project/shared";
import { allocateBudget } from "../budget/allocate";
import { sourceHeight } from "./config-message";
import type { HostPeerSession, PeerSource } from "./peer-session";

/** 房主成員列表的「中繼・轉碼／即時轉播 {解析度}」（附錄 H）：路徑判定與原片閘門同一份。 */
export function computeRelayedLabels(
  sessions: Iterable<HostPeerSession>,
  originalSource: PeerSource | null,
  liveHeight: number | null,
): Record<string, string> {
  const relayed: Record<string, string> = {};
  for (const s of sessions) {
    const tier = s.tier;
    if (s.link.path() !== "relay" || (tier !== "transcode" && tier !== "live"))
      continue;
    const source = tier === "transcode" ? s.currentSource : originalSource;
    const height =
      tier === "transcode"
        ? source && sourceHeight(source)
        : sentVideoHeight((source && sourceHeight(source)) ?? 0, liveHeight);
    relayed[s.link.memberId] = height ? `${height}P` : "";
  }
  return relayed;
}

export function relayLabelsEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keys = Object.keys(b);
  return (
    keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k])
  );
}

export type SessionSeatDecision =
  { kind: "rate"; rateBps: number } | { kind: "transcode" } | { kind: "live" };

/** 附錄 C §5：依加入順序分配預算，回傳這位收看者的配速、降第二層或落第三層決定。 */
export function allocateSessionSeat(input: {
  sessions: readonly HostPeerSession[];
  session: HostPeerSession;
  catchingUp: boolean;
  uploadBps: number;
  sourceBps: number;
  transcodeBps: number | null;
  liveMaxBitrate: number;
}): SessionSeatDecision {
  const { sessions, session, catchingUp } = input;
  const result = allocateBudget({
    uploadBps: input.uploadBps,
    sourceBps: input.sourceBps,
    transcodeBps: input.transcodeBps,
    liveMaxBitrate: input.liveMaxBitrate,
    viewers: sessions.map((s) => ({
      id: s.link.memberId,
      candidate:
        s.tier === "live" || !s.capable
          ? 3
          : s.currentSource?.tier === "transcode"
            ? 2
            : 1,
      catchingUp: s === session ? catchingUp : s.catchingUp,
      relayed: s.link.path() === "relay",
    })),
  });
  const seat = result.seats[sessions.indexOf(session)];
  const mine = session.currentSource?.tier === "transcode" ? 2 : 1;
  if (seat?.tier === 2 && mine === 1 && session.h264)
    return { kind: "transcode" };
  return seat?.tier === mine && seat.rateBps !== null
    ? { kind: "rate", rateBps: seat.rateBps }
    : { kind: "live" };
}
