/**
 * 房主端P2P 轉碼的預算席位配置與中繼解析度標示（附錄 C §5、附錄 H）：
 * 從 `engine.ts` 拆出的純函式，方便獨立閱讀與維護。
 */
import { sentVideoHeight } from "@project/shared";
import { allocateBudget } from "../budget/allocate";
import { sourceHeight } from "./config-message";
import type { HostPeerSession } from "./peer-session";

/** 房主成員列表的「中繼・轉碼／即時轉播 {解析度}」（附錄 H）：路徑判定與TURN 閘門同一份。 */
export function computeRelayedLabels(
  sessions: Iterable<HostPeerSession>,
  originalHeight: number,
  liveHeight: number | null,
): Record<string, string> {
  const relayed: Record<string, string> = {};
  for (const s of sessions) {
    const tier = s.tier;
    if (s.link.path() !== "relay" || (tier !== "transcode" && tier !== "live"))
      continue;
    const source = s.currentSource;
    const height =
      tier === "transcode"
        ? source && sourceHeight(source)
        : sentVideoHeight(originalHeight, liveHeight);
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

/** 依附錄 C §5 分配預算，回傳這位收看者的配速上限，或 null 表示即時轉播。 */
export function allocateSessionSeat(input: {
  sessions: readonly HostPeerSession[];
  session: HostPeerSession;
  catchingUp: boolean;
  uploadBps: number;
  transcodeBps: number | null;
  liveMaxBitrate: number;
}): number | null {
  const { sessions, session, catchingUp } = input;
  const result = allocateBudget({
    uploadBps: input.uploadBps,
    transcodeBps: input.transcodeBps,
    liveMaxBitrate: input.liveMaxBitrate,
    viewers: sessions.map((s) => ({
      id: s.link.memberId,
      candidate: s.tier === "live" || !s.capable ? 3 : 2,
      catchingUp: s === session ? catchingUp : s.catchingUp,
      relayed: s.link.path() === "relay",
    })),
  });
  return result.seats[sessions.indexOf(session)]?.rateBps ?? null;
}
