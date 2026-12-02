/**
 * 房主 `<video>` 的播放狀態（附錄 C §1「房主 state」、附錄 I §1）。
 *
 * - `playing` = 沒暫停、不在 seeking、`readyState ≥ 3`；`mediaTime` = 房主畫面時間；
 *   `hostClock` = 讀取當下的房主時鐘。
 * - 房主每次自己跳轉 `seekId` 加 1，`seekTarget` = `seeking` 當下的 `currentTime`。
 * - `play`、`pause`、`playing`、`waiting`、`seeking`、`seeked`、`ratechange` 時立刻通知，另每秒一次。
 */
import type { StateMessage } from "../protocol/messages";
import { DisplayClock } from "../sync/display-time";

export interface HostStateEnv {
  now(): number;
  hostClock(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

const EVENTS = [
  "play",
  "pause",
  "playing",
  "waiting",
  "seeking",
  "seeked",
  "ratechange",
  "ended",
  "emptied",
] as const;

export class HostStateTracker {
  private display = new DisplayClock();
  private seekId = 0;
  private seekTarget = 0;
  private waiting = false;
  private interval: unknown;
  private frameHandle = 0;
  private readonly cleanup: (() => void)[] = [];
  config = 0;
  waitId: number | null = null;
  waitingFor: string[] = [];

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly env: HostStateEnv,
    private readonly emit: (state: StateMessage) => void,
  ) {
    this.seekTarget = video.currentTime;
    for (const type of EVENTS) {
      const handler = () => this.onEvent(type);
      video.addEventListener(type, handler);
      this.cleanup.push(() => video.removeEventListener(type, handler));
    }
    this.interval = env.setInterval(() => this.emit(this.state()), 1000);
    this.watchFrames();
  }

  private watchFrames() {
    if (typeof this.video.requestVideoFrameCallback !== "function") return;
    const loop: VideoFrameRequestCallback = (now, metadata) => {
      this.display.onFrame(
        metadata.expectedDisplayTime ?? now,
        metadata.mediaTime,
      );
      this.frameHandle = this.video.requestVideoFrameCallback(loop);
    };
    this.frameHandle = this.video.requestVideoFrameCallback(loop);
    this.cleanup.push(() =>
      this.video.cancelVideoFrameCallback?.(this.frameHandle),
    );
  }

  private onEvent(type: (typeof EVENTS)[number]) {
    if (type === "waiting") this.waiting = true;
    if (type === "playing" || type === "seeked") this.waiting = false;
    if (type === "seeking") {
      this.seekId++;
      this.seekTarget = this.video.currentTime;
    }
    if (type === "emptied") {
      this.seekId++;
      this.seekTarget = 0;
    }
    if (type !== "playing" && type !== "seeked") this.display.invalidate();
    this.emit(this.state());
  }

  /** 立刻送一則 state（全房等待名單改變時）。 */
  emitNow() {
    this.emit(this.state());
  }

  get element(): HTMLVideoElement {
    return this.video;
  }

  /** 選入口用的房主播放速率 ρ（附錄 C §3）：沒按暫停（含 seeking、緩衝中）就是 playbackRate。 */
  intendedRate(): number {
    const v = this.video;
    if (v.paused || v.ended) return 0;
    return v.playbackRate > 0 ? v.playbackRate : 1;
  }

  state(): StateMessage {
    const v = this.video;
    const playing = !v.paused && !v.seeking && v.readyState >= 3 && !v.ended;
    return {
      type: "state",
      config: this.config,
      seekId: this.seekId,
      playing,
      ended: v.ended,
      mediaTime: this.display.displayTime({
        now: this.env.now(),
        currentTime: v.currentTime,
        paused: v.paused,
        seeking: v.seeking,
        waiting: this.waiting,
        playbackRate: v.playbackRate,
      }),
      hostClock: this.env.hostClock(),
      rate: v.playbackRate > 0 ? v.playbackRate : 1,
      seekTarget: this.seekTarget,
      waitId: this.waitId,
      waitingFor: this.waitingFor,
    };
  }

  destroy() {
    this.env.clearInterval(this.interval);
    for (const fn of this.cleanup) fn();
  }
}
