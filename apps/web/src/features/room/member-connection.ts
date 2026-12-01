import type { MemberFailureReason, MemberStatus } from "@project/shared";

// 房主成員列表的連線狀態文字（streaming.md §3「房主成員列表」，BUG-007）：
// 依收看者回報的 state、reason、retry 組成，例如「無法直連・即將重試（第 1 次）」。

const STATE_LABEL: Record<MemberStatus["state"], string> = {
  waiting: "等待中",
  connecting: "連線中",
  playing: "觀看中",
  buffering: "緩衝中",
  failed: "連線失敗",
};

const REASON_LABEL: Record<MemberFailureReason, string> = {
  no_direct_connection: "無法直連",
  ice_failed: "影音連線失敗",
  no_offer: "收不到房主的連線",
};

export function connectionLabel(
  status: Pick<MemberStatus, "state" | "reason" | "retry">,
): string {
  const reason = status.reason ? REASON_LABEL[status.reason] : null;
  if (status.state === "failed") {
    const failed = reason ?? STATE_LABEL.failed;
    if (status.retry !== undefined)
      return `${failed}・即將重試（第 ${status.retry} 次）`;
    return reason ? `${failed}・已停止自動重試` : failed;
  }
  if (status.state === "connecting" && status.retry !== undefined) {
    const retrying = `重試中（第 ${status.retry} 次）`;
    return reason ? `${retrying}・上次${reason}` : retrying;
  }
  return STATE_LABEL[status.state];
}
