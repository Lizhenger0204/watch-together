/**
 * 房主端全房等待控制與 `<video>` 連動（附錄 I §6）：從 `engine.ts` 拆出，維持單檔精簡。
 */
import type { StateMessage, StatusMessage } from "../protocol/messages";
import { RoomWaitController, type WaitAction } from "../sync/room-wait";
import type { HostStateTracker } from "./host-state";

export class HostWaitGlue {
  private readonly controller = new RoomWaitController();
  private waitTimer: unknown = null;
  private selfAction = 0;
  private detachManual: (() => void) | null = null;

  constructor(
    private readonly env: {
      now(): number;
      setInterval(fn: () => void, ms: number): unknown;
      clearInterval(id: unknown): void;
      tracker(): HostStateTracker | null;
      state(): StateMessage | null;
      isWaiting(): boolean;
      onWaitingChange(waiting: readonly string[] | null): void;
      onDegrade(memberId: string, reason: string): void;
    },
  ) {}

  attach(video: HTMLVideoElement | null) {
    this.detachManual?.();
    this.detachManual = video ? this.watchManual(video) : null;
    if (!this.waitTimer)
      this.waitTimer = this.env.setInterval(
        () => this.apply(this.controller.tick(this.env.now())),
        1000,
      );
  }

  onStatus(memberId: string, message: StatusMessage, participant: boolean) {
    const state = this.env.state();
    this.apply(
      this.controller.status(
        this.env.now(),
        memberId,
        {
          epoch: message.epoch,
          seekId: message.seekId,
          lagMs: message.lagMs,
          readyWaitId: message.readyWaitId,
        },
        {
          hostPlaying: state?.playing ?? false,
          ended: state?.ended ?? false,
          seekId: state?.seekId ?? 0,
          participant,
        },
      ),
    );
  }

  onNewEpoch(memberId: string, epoch: number) {
    this.controller.newEpoch(memberId, epoch);
  }

  remove(memberId: string) {
    this.apply(this.controller.remove(memberId));
  }

  /** 房主按「略過並繼續」。 */
  skip() {
    this.apply(this.controller.skip(this.env.now()));
  }

  /** 房主按「保持暫停」。 */
  keepPaused() {
    this.apply(this.controller.keepPaused());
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
      if (this.selfAction === 0 && this.env.isWaiting()) this.skip();
    };
    const onSeeking = () => {
      if (this.selfAction > 0 || !this.env.isWaiting()) return;
      this.apply(this.controller.hostSeek());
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
    this.env.clearInterval(this.waitTimer);
    this.waitTimer = null;
    this.detachManual?.();
    this.detachManual = null;
  }
}
