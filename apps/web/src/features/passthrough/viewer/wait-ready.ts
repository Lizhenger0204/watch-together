/**
 * 收看端「對這個 waitId 已準備好」的判定（ADR 0007 附錄 I §4）。
 *
 * - 畫面失效界線：收到這個 `waitId` 的第一則 `state`、開新 epoch、`seekId` 改變、自發跳轉發出；
 *   記下當時的本機時鐘。之後只有 `presentationTime` 晚於最近一道界線、`mediaTime` 與 E 相差
 *   < 100 ms 的畫面才算。
 * - 沒有合格畫面時對 E 自發跳轉一次；`seeked` 後 1 秒內仍沒有合格回呼，改以「該次跳轉的 seeked、
 *   `readyState ≥ HAVE_CURRENT_DATA` 且 |currentTime − E| < 100 ms」視為已呈現（只用於 readyWaitId）。
 * - 每一軌都已附加 `[E, min(E + 2 秒, end))`，或照附錄 F §2 已到片尾。
 */
import { ROOM_WAIT } from "../sync/room-wait";

export const WAIT_READY = {
  tolerance: 0.1,
  buffer: ROOM_WAIT.bufferSeconds,
  seekedFallbackMs: 1000,
} as const;

export interface WaitFrame {
  mediaTime: number;
  presentationTime: number;
}

export class WaitReadiness {
  private key = "";
  private boundary = 0;
  private presented = false;
  private seekIssuedAt: number | null = null;
  private seekedAt: number | null = null;
  private seekedOk = false;

  /** 識別（`config:epoch:seekId:waitId`）改變就是一道新界線。 */
  update(key: string, now: number) {
    if (key === this.key) return;
    this.key = key;
    this.mark(now);
  }

  private mark(now: number) {
    this.boundary = now;
    this.presented = false;
    this.seekIssuedAt = null;
    this.seekedAt = null;
    this.seekedOk = false;
  }

  /** `requestVideoFrameCallback` 的畫面。 */
  frame(frame: WaitFrame, expected: number) {
    if (
      frame.presentationTime > this.boundary &&
      Math.abs(frame.mediaTime - expected) < WAIT_READY.tolerance
    )
      this.presented = true;
  }

  /** 自發跳轉發出（也是一道界線）。 */
  seekIssued(now: number) {
    this.mark(now);
    this.seekIssuedAt = now;
  }

  /** 這次自發跳轉的 `seeked`。 */
  seeked(
    now: number,
    readyState: number,
    currentTime: number,
    expected: number,
  ) {
    if (this.seekIssuedAt === null) return;
    this.seekedAt = now;
    this.seekedOk =
      readyState >= 2 &&
      Math.abs(currentTime - expected) < WAIT_READY.tolerance;
  }

  /**
   * 回傳要不要對 E 自發跳轉（沒有合格畫面、還沒跳過），以及是否已準備好。
   * `buffered` = 每一軌都已附加需要的範圍（或已到片尾）。
   */
  evaluate(
    now: number,
    clockValid: boolean,
    buffered: boolean,
  ): { ready: boolean; seekToExpected: boolean } {
    const fallback =
      this.seekedAt !== null &&
      this.seekedOk &&
      now - this.seekedAt >= WAIT_READY.seekedFallbackMs;
    const shown = this.presented || fallback;
    return {
      ready: clockValid && buffered && shown,
      seekToExpected: buffered && !shown && this.seekIssuedAt === null,
    };
  }
}
