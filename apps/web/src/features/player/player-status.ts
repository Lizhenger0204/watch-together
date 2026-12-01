import type { MemberState } from "@project/shared";
import type { RetryView } from "../room/viewer-retry";

// 收看端播放器的狀態提示（streaming.md §7）：等待房主開播、連線中、播放中、緩衝中、
// 連線失敗（提供「重新連線」）；P2P 自動重試時附上原因與進度（§3，BUG-007）。

export type PlayerStatusInput = {
  live: boolean;
  state: MemberState;
  /** 連線失敗時顯示的原因（TransportError.message）。 */
  errorMessage: string | null;
  hostName: string | null;
  hostOnline: boolean;
  /** 房主是否仍在房間成員名單內（未提供時視為 true）。 */
  hostPresent?: boolean;
  /** P2P 自動重試的進度；沒有失敗過時為 null 或省略。 */
  retry?:
    | (Pick<RetryView, "attempt" | "max" | "phase"> & {
        /** 上一次失敗的原因（重試中顯示）。 */
        errorMessage: string | null;
      })
    | null;
};

export type PlayerStatus = {
  /** null 代表正在播放，不蓋任何提示。可能有換行（第二行是重試進度）。 */
  text: string | null;
  tone: "info" | "error";
  /** 顯示「重新連線」按鈕。 */
  reconnect: boolean;
};

export function playerStatus(input: PlayerStatusInput): PlayerStatus {
  const host = input.hostName ?? "房主";
  if (!input.live) {
    if (input.hostPresent === false) {
      return {
        text: "房主已離開房間。",
        tone: "info",
        reconnect: false,
      };
    }
    return {
      text: input.hostOnline
        ? `等待 ${host} 開始播放…`
        : "房主目前離線，等待房主回來…",
      tone: "info",
      reconnect: false,
    };
  }
  switch (input.state) {
    case "playing":
      return { text: null, tone: "info", reconnect: false };
    case "buffering":
      return { text: "緩衝中…", tone: "info", reconnect: false };
    case "failed": {
      const reason = input.errorMessage ?? "連線失敗。";
      const retry = input.retry;
      const progress =
        retry?.phase === "waiting"
          ? `稍後自動重試（第 ${retry.attempt}／${retry.max} 次）…`
          : retry?.phase === "exhausted"
            ? `已自動重試 ${retry.max} 次，請確認網路後按「重新連線」。`
            : null;
      return {
        text: progress ? `${reason}\n${progress}` : reason,
        tone: "error",
        reconnect: true,
      };
    }
    default: {
      const retry = input.retry;
      if (retry?.phase === "connecting" || retry?.phase === "waiting") {
        const progress = `正在自動重試（第 ${retry.attempt}／${retry.max} 次）…`;
        return {
          text: retry.errorMessage
            ? `${retry.errorMessage}\n${progress}`
            : progress,
          tone: "info",
          reconnect: true,
        };
      }
      return { text: "連線中…", tone: "info", reconnect: false };
    }
  }
}
