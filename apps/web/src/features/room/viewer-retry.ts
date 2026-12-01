import type { MemberStatus } from "@project/shared";
import type { TransportError } from "../transport";

// 收看者 P2P 連線失敗後的自動重試（streaming.md §3「收看者連線逾時、失敗原因與自動重試」，BUG-007）。
// 重試會換新的 WebSocket（新的 ViewerSession），所以次數放在這裡，由 use-room 跨連線持有。

/** 第 n 次自動重試前要等的毫秒；長度就是自動重試的次數上限。 */
export const AUTO_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export type RetryView = {
  /** 第幾次自動重試（1 起算）。 */
  attempt: number;
  max: number;
  /** waiting：等待中，時間到就重試；connecting：這次重試正在連線；exhausted：次數用完，等手動重試。 */
  phase: "waiting" | "connecting" | "exhausted";
  /** 最近一次失敗（畫面顯示原因）。 */
  error: TransportError | null;
};

export class ViewerRetry {
  private attempt = 0;
  private exhausted = false;
  private lastError: TransportError | null = null;

  /** 記下一次失敗；回傳下一次自動重試前要等的毫秒，次數用完回傳 null。 */
  fail(error: TransportError): number | null {
    this.lastError = error;
    const delay = AUTO_RETRY_DELAYS_MS[this.attempt];
    if (delay === undefined) {
      this.exhausted = true;
      return null;
    }
    this.attempt += 1;
    return delay;
  }

  /** 連上、手動重新連線、停播或切換模式時歸零。 */
  reset() {
    this.attempt = 0;
    this.exhausted = false;
    this.lastError = null;
  }

  /** 目前的重試進度；沒有失敗過時為 null。`waiting` 由房間層告知（它持有計時器）。 */
  view(waiting: boolean): RetryView | null {
    if (this.attempt === 0 && !this.exhausted) return null;
    return {
      attempt: this.attempt,
      max: AUTO_RETRY_DELAYS_MS.length,
      phase: waiting ? "waiting" : this.exhausted ? "exhausted" : "connecting",
      error: this.lastError,
    };
  }
}

/** `member:status` 的 reason／retry（protocol.md MemberStatus）：只在失敗或重試中帶。 */
export function retryStatus(
  state: MemberStatus["state"],
  retry: RetryView | null,
  error: TransportError | null,
): Pick<MemberStatus, "reason" | "retry"> {
  const status: Pick<MemberStatus, "reason" | "retry"> = {};
  const retrying = retry !== null && retry.phase !== "exhausted";
  if (state !== "failed" && !(state === "connecting" && retrying))
    return status;
  const reason = (error ?? retry?.error)?.reason;
  if (reason) status.reason = reason;
  if (retrying) status.retry = retry.attempt;
  return status;
}
