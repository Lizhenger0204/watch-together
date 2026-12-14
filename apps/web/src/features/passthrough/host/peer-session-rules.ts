/**
 * 房主單一連線的逾時、降層與TURN 閘門規則（附錄 B §4、§7，F §2，H）。從 peer-session.ts 拆出
 * （檔案大小上限）。
 */
import { RELAY_VIDEO_BPS } from "../budget/allocate";
import {
  LEAD_BYTES_MIN,
  localChunkLimit,
  negotiatedChunk,
  PASSTHROUGH_VERSION,
} from "../protocol/constants";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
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
  source: Pick<PeerSource, "videoBitrate"> | null | undefined,
): boolean {
  return (source?.videoBitrate ?? Infinity) <= RELAY_VIDEO_BPS;
}

/** TURN 閘門（附錄 H）：直連一律開；經 TURN 只開給上面那種第二層。 */
export function gateOpenFor(
  path: "direct" | "relay" | "unknown",
  source: Pick<PeerSource, "videoBitrate"> | null | undefined,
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

/** 檢查 `hello` 的版本、能力與協商 chunk（附錄 B §4、F §3）。 */
export function evaluateHello(
  m: Extract<ViewerMessage, { type: "hello" }>,
  sctpMaxMessageSize: number | null,
): { ok: true; chunk: number } | { ok: false; reason: string } {
  if (m.version !== PASSTHROUGH_VERSION || m.caps.mse === "none")
    return { ok: false, reason: "caps" };
  const chunk = negotiatedChunk(localChunkLimit(sctpMaxMessageSize), m.chunk);
  if (chunk <= 64) return { ok: false, reason: "chunk" };
  if (!m.caps.h264) return { ok: false, reason: "codec" };
  return { ok: true, chunk };
}

export function buildProbeMessage(source: PeerSource): HostMessage {
  return {
    type: "probe",
    config: source.config,
    video: source.videoMime,
    ...(source.model.audio ? { audio: source.model.audio.mime } : {}),
  };
}

/** 房主單連線的階段逾時與靜默逾時計時器。 */
export class PeerTimers {
  private main: unknown = null;
  private silence: unknown = null;

  constructor(
    private readonly env: {
      setTimeout(fn: () => void, ms: number): unknown;
      clearTimeout(id: unknown): void;
    },
    private readonly onTimeout: (reason: string) => void,
  ) {}

  arm(ms: number, reason: string) {
    this.disarm();
    this.main = this.env.setTimeout(
      () => this.onTimeout(`timeout-${reason}`),
      ms,
    );
  }

  disarm() {
    this.env.clearTimeout(this.main);
    this.main = null;
  }

  armSilence(active: boolean) {
    this.env.clearTimeout(this.silence);
    this.silence = active
      ? this.env.setTimeout(
          () => this.onTimeout("silent"),
          HOST_TIMEOUTS.silence,
        )
      : null;
  }

  clearAll() {
    this.disarm();
    this.env.clearTimeout(this.silence);
    this.silence = null;
  }
}
