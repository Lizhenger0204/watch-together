/**
 * 房主單一連線的逾時、降層與原片閘門規則（附錄 B §4、§7，F §2，H）。從 peer-session.ts 拆出
 * （檔案大小上限）。
 */
import { RELAY_VIDEO_BPS } from "../budget/allocate";
import { LEAD_BYTES_MIN } from "../protocol/constants";
import type { PeerSource } from "./peer-session-types";
export const HOST_TIMEOUTS = {
  hello: 5_000,
  probe: 3_000,
  path: 5_000,
  ready: 5_000,
  silence: 5_000,
  position: 10_000,
  /** 等第二層試轉（引擎稍後 setSource 或 fallback）。 */
  transcode: 15_000,
} as const;

/** 收看端 `fail` 裡可以先降到第二層的原因（附錄 B §4 第 6 步）。 */
export const DEMOTABLE = new Set(["mse", "append", "quota"]);
/** 同一條連線上不可恢復的降層原因（附錄 B §7：協定錯誤、頻道關閉、裝置無 MSE、hello 未通）。 */
export const PERMANENT_LIVE = new Set([
  "ctl-closed",
  "caps",
  "chunk",
  "timeout-hello",
]);

export type Phase =
  "hello" | "probe" | "path" | "ready" | "serving" | "live" | "closed";

/** 經 TURN 也能送的來源：第二層且影像位元率 ≤ 8 Mbps（附錄 H）。 */
export function relayTranscodeOk(
  source: Pick<PeerSource, "tier" | "videoBitrate"> | null | undefined,
): boolean {
  return (
    source?.tier === "transcode" &&
    (source.videoBitrate ?? Infinity) <= RELAY_VIDEO_BPS
  );
}

/** 原片閘門（附錄 H）：直連一律開；經 TURN 只開給上面那種第二層。 */
export function gateOpenFor(
  path: "direct" | "relay" | "unknown",
  source: Pick<PeerSource, "tier" | "videoBitrate"> | null | undefined,
): boolean {
  return path === "direct" || (path === "relay" && relayTranscodeOk(source));
}

/** 收到 `quota` 時把 `LEAD_BYTES` 減半，不低於 16 MiB（附錄 C §4）。 */
export function halveLeadBytes(leadBytes: number): number {
  return Math.max(LEAD_BYTES_MIN, leadBytes / 2);
}

/** 定位期限不計房主暫停、房主尚未到達未來入口、與「點擊開始觀看」的時間（附錄 C §3）。 */
export function shouldExtendPositionTimeout(input: {
  aligned: boolean;
  viewerState: string;
  hostPlaying: boolean | undefined;
  hostMediaTime: number | undefined;
  entryStart: number | undefined;
}): boolean {
  if (input.aligned) return false;
  return (
    input.viewerState === "awaitingClick" ||
    !input.hostPlaying ||
    (input.entryStart !== undefined &&
      (input.hostMediaTime ?? Infinity) < input.entryStart)
  );
}
