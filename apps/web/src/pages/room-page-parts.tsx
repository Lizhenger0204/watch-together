import { useState } from "react";
import { Notice } from "../components/ui";
import type { HostPhase } from "../features/room/host-session-types";
import type { RoomView } from "../features/room/room-state";
import { ApiError } from "../lib/api";
import type { ConnectionState } from "../lib/signal";

// RoomPage 的小元件與輔助函式（拆出來讓 RoomPage.tsx 維持在 20 KB 以內）。

/** 留在房間頁顯示的結束畫面（4000、驗證後的 4400）。要回首頁的情況見 roomExit。 */
export function closedMessage(
  view: RoomView,
): { title: string; detail: string } | null {
  const c = view.connection;
  if (c.status !== "closed") return null;
  switch (c.reason) {
    case "replaced":
      return {
        title: "你在另一個分頁開了這個房間",
        detail: "同一個人只能在一個分頁使用。要在這裡繼續，請重新整理。",
      };
    case "bad_request":
      return {
        title: "網頁版本已更新",
        detail: "請重新整理頁面。",
      };
    default:
      return null;
  }
}

export function ConnectionNotice({
  connection,
}: {
  connection: ConnectionState;
}) {
  if (connection.status === "connecting") return <Notice>連線中…</Notice>;
  if (connection.status === "reconnecting") {
    return (
      <Notice tone="warning">
        連線中斷，正在重新連線（第 {connection.attempt} 次）…
      </Notice>
    );
  }
  return null;
}

export function useActionError() {
  const [error, setError] = useState("");
  const run = (promise: Promise<unknown> | undefined) => {
    setError("");
    promise?.catch((e: unknown) =>
      setError(e instanceof ApiError ? e.message : "操作失敗，請稍後再試。"),
    );
  };
  return { error, run, clear: () => setError("") };
}

export function hostTitle(
  phase: HostPhase,
  liveTitle: string | null,
  localTitle: string,
) {
  switch (phase) {
    case "live":
      return `直播中：${liveTitle ?? ""}`;
    case "starting":
      return "開播中…";
    case "stopping":
      return "停止直播中…";
    case "switching":
      return "切換中…";
    case "waiting":
      return "直播暫停中";
    default:
      return localTitle || "選擇要播放的影片";
  }
}
