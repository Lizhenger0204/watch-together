/**
 * 畫面時間（附錄 C §1）：錨點 = 最近一次 `requestVideoFrameCallback` 的
 * `{ p: expectedDisplayTime, m: mediaTime }`；條件成立時外插，否則用 `currentTime`。
 */
export const ANCHOR_MAX_AGE_MS = 250;

export interface VideoSnapshot {
  now: number;
  currentTime: number;
  paused: boolean;
  seeking: boolean;
  /** 收到 `waiting` 之後、`playing` 之前。 */
  waiting: boolean;
  playbackRate: number;
}

export class DisplayClock {
  private anchor: { p: number; m: number } | null = null;

  /** `requestVideoFrameCallback` 回呼。 */
  onFrame(expectedDisplayTime: number, mediaTime: number) {
    this.anchor = { p: expectedDisplayTime, m: mediaTime };
  }

  /** `pause`、`seeking`、`waiting`、`ratechange`、換來源時呼叫。 */
  invalidate() {
    this.anchor = null;
  }

  displayTime(video: VideoSnapshot): number {
    const a = this.anchor;
    if (
      !video.paused &&
      !video.seeking &&
      !video.waiting &&
      a &&
      video.now - a.p < ANCHOR_MAX_AGE_MS
    ) {
      return a.m + ((video.now - a.p) / 1000) * video.playbackRate;
    }
    return video.currentTime;
  }
}

export interface HostState {
  config: number;
  seekId: number;
  playing: boolean;
  ended: boolean;
  /** 秒。 */
  mediaTime: number;
  /** 房主時鐘（毫秒）。 */
  hostClock: number;
  rate: number;
  seekTarget: number;
  waitId: number | null;
  waitingFor: string[];
}

/** 應在時間 `E`（秒）。`localClock` 為本機時鐘，`offset` 為對時估計（房主 − 本機）。 */
export function expectedTime(
  state: HostState,
  localClock: number,
  offset: number,
): number {
  if (!state.playing) return state.mediaTime;
  return (
    state.mediaTime +
    ((localClock + offset - state.hostClock) / 1000) * state.rate
  );
}
