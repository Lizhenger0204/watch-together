/**
 * 房主端全房等待與 `<video>` 連動（附錄 I §6）：從 `engine.ts` 拆出，維持單檔精簡。
 */
import type { HostStateTracker } from "./host-state";
import type { WaitAction } from "../sync/room-wait";

export class HostWaitGlue {
  private selfAction = 0;
  private detachManual: (() => void) | null = null;

  constructor(
    private readonly env: {
      tracker(): HostStateTracker | null;
      isWaiting(): boolean;
      onManualSkip(): void;
      onManualSeek(): void;
      onWaitingChange(waiting: readonly string[] | null): void;
      onDegrade(memberId: string, reason: string): void;
    },
  ) {}

  attach(video: HTMLVideoElement | null) {
    this.detachManual?.();
    this.detachManual = video ? this.watchManual(video) : null;
  }

  private videoCall(fn: (v: HTMLVideoElement) => unknown) {
    const video = this.env.tracker()?.element;
    if (!video) return;
    this.selfAction++;
    try {
      const result = fn(video);
      if (result instanceof Promise) result.catch(() => {});
    } finally {
      queueMicrotask(() => this.selfAction--);
    }
  }

  apply(actions: WaitAction[]) {
    for (const action of actions) {
      const tracker = this.env.tracker();
      switch (action.type) {
        case "startWait":
        case "updateWait":
          if (action.type === "startWait") this.videoCall((v) => v.pause());
          if (tracker) {
            tracker.waitId = action.waitId;
            tracker.waitingFor = action.waitingFor;
          }
          this.env.onWaitingChange(action.waitingFor);
          break;
        case "resume":
        case "endWait":
          if (tracker) {
            tracker.waitId = null;
            tracker.waitingFor = [];
          }
          this.env.onWaitingChange(null);
          if (action.type === "resume") this.videoCall((v) => v.play());
          break;
        case "degrade":
          this.env.onDegrade(action.memberId, action.reason);
          break;
      }
      tracker?.emitNow();
    }
  }

  /** 等待中房主手動按播放 = 略過；跳轉 = 取消等待、完成後繼續播放（附錄 I §6）。 */
  private watchManual(video: HTMLVideoElement) {
    const onPlay = () => {
      if (this.selfAction === 0 && this.env.isWaiting())
        this.env.onManualSkip();
    };
    const onSeeking = () => {
      if (this.selfAction > 0 || !this.env.isWaiting()) return;
      this.env.onManualSeek();
      video.addEventListener("seeked", () => this.videoCall((v) => v.play()), {
        once: true,
      });
    };
    video.addEventListener("play", onPlay);
    video.addEventListener("seeking", onSeeking);
    return () => {
      video.removeEventListener("play", onPlay);
      video.removeEventListener("seeking", onSeeking);
    };
  }

  destroy() {
    this.detachManual?.();
    this.detachManual = null;
  }
}
