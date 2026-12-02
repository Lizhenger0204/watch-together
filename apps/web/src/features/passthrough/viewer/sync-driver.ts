/**
 * 收看端同步驅動：把附錄 C §2 的狀態機套到 `<video>`（暫停、播放、調速、跳轉），
 * 並以 `requestVideoFrameCallback` 判斷畫面時間與「對齊」（C §1、§3）。
 */
import type { StateMessage } from "../protocol/messages";
import { DisplayClock, expectedTime } from "../sync/display-time";
import {
  isAligned,
  PlaybackMachine,
  type Command,
} from "../sync/playback-machine";

export interface SyncContext {
  state: StateMessage | null;
  /** 對時估計（房主 − 本機，毫秒）；沒有有效樣本時 null。 */
  offset: number | null;
  localClock: number;
  hasEntryData: boolean;
  entryTime: number;
  hasBuffer(at: number, seconds: number): boolean;
  endReached: boolean;
  end: number;
  frame: number;
  lastFrame: number;
  epochKey: string;
  /** 動態起播門檻（秒）；省略用預設 4 秒。 */
  startBuffer?(at: number): number;
}

export interface SyncResult {
  expected: number | null;
  display: number;
  report: "buffering" | "stuck" | null;
  driftMs: number | null;
  lagMs: number | null;
  aligned: boolean;
  /** 本次房主跳轉（`seekId`）是否已呈現對齊影格。 */
  seekAligned: boolean;
  playing: boolean;
  /** 狀態機此刻的狀態（診斷用）。 */
  state: string;
  /** 狀態機此刻等待的範圍（`waitData`）。 */
  waitRange: { from: number; to: number } | null;
}

export class SyncDriver {
  private machine = new PlaybackMachine();
  private display = new DisplayClock();
  private frameHandle = 0;
  private alignedKey: string | null = null;
  private seekAlignedKey: string | null = null;
  private lastExpected: number | null = null;
  private lastEntry = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cleanup: (() => void)[] = [];
  private seekKey = "";
  private lagKey = "";
  private canReveal = false;
  private readonly opacity: string;
  armed = false;
  onBlocked: (() => void) | null = null;
  onWake: (() => void) | null = null;
  /** 每一張呈現的畫面（全房等待的就緒判定用，附錄 I §4）。 */
  onFrame: ((mediaTime: number, presentationTime: number) => void) | null =
    null;
  /** 任何 `seeked`（全房等待的自發跳轉後備判定用）。 */
  onSeeked: (() => void) | null = null;

  constructor(private readonly video: HTMLVideoElement) {
    this.opacity = video.style.opacity;
    // Chrome 會在 MSE 補滿前先解出暫停影格；等起播門檻和對齊同時成立才顯示。
    video.style.opacity = "0";
    const invalidate = () => this.display.invalidate();
    for (const type of [
      "pause",
      "seeking",
      "waiting",
      "ratechange",
      "emptied",
    ]) {
      video.addEventListener(type, invalidate);
      this.cleanup.push(() => video.removeEventListener(type, invalidate));
    }
    const seeked = () => {
      this.machine.seeked(performance.now(), this.seekKey);
      this.onSeeked?.();
      this.onWake?.();
    };
    video.addEventListener("seeked", seeked);
    this.cleanup.push(() => video.removeEventListener("seeked", seeked));
    if (typeof video.requestVideoFrameCallback === "function") {
      const loop: VideoFrameRequestCallback = (now, meta) => {
        this.display.onFrame(meta.expectedDisplayTime ?? now, meta.mediaTime);
        this.checkAligned(meta.mediaTime);
        this.onFrame?.(meta.mediaTime, meta.presentationTime ?? now);
        this.frameHandle = video.requestVideoFrameCallback(loop);
      };
      this.frameHandle = video.requestVideoFrameCallback(loop);
      this.cleanup.push(() =>
        video.cancelVideoFrameCallback?.(this.frameHandle),
      );
    }
  }

  private checkAligned(mediaTime: number) {
    if (this.lastExpected === null) return;
    if (isAligned(mediaTime, this.lastEntry, this.lastExpected)) {
      this.alignedKey = this.currentEpochKey;
      this.seekAlignedKey = this.lagKey;
      this.revealAligned();
    }
  }

  private revealAligned() {
    if (this.canReveal && this.seekAlignedKey === this.lagKey)
      this.video.style.opacity = this.opacity;
  }

  private currentEpochKey = "";

  tick(ctx: SyncContext): SyncResult {
    const v = this.video;
    this.currentEpochKey = ctx.epochKey;
    const state = ctx.state;
    // 跳轉識別含 waitId（附錄 C §2）；落後量的「本次跳轉已對齊」只看 seekId（附錄 I §1）。
    const lagKey = `${ctx.epochKey}:${state?.seekId ?? 0}`;
    if (lagKey !== this.lagKey) {
      v.style.opacity = "0";
      this.canReveal = false;
      this.lagKey = lagKey;
    }
    this.seekKey = `${this.lagKey}:${state?.waitId ?? ""}`;
    const display = this.display.displayTime({
      now: performance.now(),
      currentTime: v.currentTime,
      paused: v.paused,
      seeking: v.seeking,
      waiting: v.readyState < 3,
      playbackRate: v.playbackRate,
    });
    const expected =
      state && ctx.offset !== null
        ? expectedTime(state, ctx.localClock, ctx.offset)
        : null;
    this.lastExpected = expected;
    this.lastEntry = ctx.entryTime;
    const intent = state
      ? `${ctx.epochKey}:${state.config}:${state.playing}:${state.rate}`
      : "";
    this.machine.setIntent(intent);
    const decision = this.machine.evaluate({
      now: performance.now(),
      hasEntryData: ctx.hasEntryData,
      clockValid: expected !== null && this.armed,
      hostPlaying: state?.playing ?? false,
      hostEnded: state?.ended ?? false,
      rate: state?.rate ?? 1,
      expected: expected ?? 0,
      display,
      paused: v.paused,
      playbackRate: v.playbackRate,
      end: ctx.end,
      frame: ctx.frame,
      lastFrame: ctx.lastFrame,
      hasBuffer: ctx.hasBuffer,
      endReached: ctx.endReached,
      seekKey: this.seekKey,
      epochKey: ctx.epochKey,
      seekId: state?.seekId ?? 0,
      startBuffer: ctx.startBuffer,
    });
    this.canReveal =
      this.machine.isPrimed(this.lagKey) ||
      (decision.state === "ended" && ctx.endReached);
    this.revealAligned();
    for (const command of decision.commands) this.apply(command);
    const aligned = this.alignedKey === ctx.epochKey;
    const seekAligned = this.seekAlignedKey === this.lagKey;
    let lagMs: number | null = null;
    if (expected !== null && state) {
      const p = seekAligned ? display : state.seekTarget;
      lagMs = Math.max(0, expected - p) * 1000;
    }
    return {
      expected,
      display,
      report: decision.report,
      driftMs: expected === null ? null : (display - expected) * 1000,
      lagMs,
      aligned,
      seekAligned,
      playing: !v.paused,
      waitRange: decision.waitRange,
      state: decision.state,
    };
  }

  private apply(command: Command) {
    const v = this.video;
    switch (command.type) {
      case "pause":
        v.pause();
        return;
      case "play":
        if (!this.armed) return;
        v.play().catch((error: unknown) => {
          if (error instanceof DOMException && error.name === "AbortError")
            return;
          this.armed = false;
          this.onBlocked?.();
        });
        return;
      case "rate":
        v.playbackRate = command.value;
        return;
      case "seek":
        v.currentTime = command.to;
        return;
      case "wake":
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(
          () => this.onWake?.(),
          Math.max(0, command.at - performance.now()),
        );
        return;
    }
  }

  /** 全房等待：對 E 自發跳轉一次（附錄 I §4），讓瀏覽器重新呈現一格。 */
  seekTo(time: number) {
    this.video.currentTime = time;
  }

  destroy() {
    this.video.style.opacity = this.opacity;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const fn of this.cleanup) fn();
  }
}
