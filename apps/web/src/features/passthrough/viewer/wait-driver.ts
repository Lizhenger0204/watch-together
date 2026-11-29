/** 收看端的全房等待（ADR 0007 附錄 I §4）：急件範圍、準備好判定與提示。 */
import type { StateMessage } from "../protocol/messages";
import type { MseSink } from "./mse-sink";
import type { EpochReceiver } from "./receiver";
import type { SyncDriver } from "./sync-driver";
import { WAIT_READY, WaitReadiness } from "./wait-ready";

export class WaitDriver {
  private readiness = new WaitReadiness();
  private plannedWait: string | null = null;
  readyWaitId: number | null = null;

  constructor(
    private readonly state: () => StateMessage | null,
    private readonly selfId: () => string | null,
    private readonly now: () => number,
  ) {}

  /** 把同步驅動的畫面與 seeked 接進來。 */
  attach(
    sync: Pick<SyncDriver, "onFrame" | "onSeeked">,
    video: () => HTMLVideoElement | null,
  ) {
    sync.onFrame = (mediaTime, presentationTime) => {
      const s = this.state();
      if (s?.waitId != null)
        this.readiness.frame({ mediaTime, presentationTime }, s.mediaTime);
    };
    sync.onSeeked = () => {
      const s = this.state();
      const v = video();
      if (v && s?.waitId != null)
        this.readiness.seeked(
          this.now(),
          v.readyState,
          v.currentTime,
          s.mediaTime,
        );
    };
  }

  waitingForMe(): boolean {
    const id = this.selfId();
    return !!id && !!this.state()?.waitingFor.includes(id);
  }

  /** 每輪只因接不上前綴重開一次；新入口之後的段按順序補。 */
  needsEpoch(
    receiver: Pick<EpochReceiver, "canAppendBefore"> | null,
    sink: Pick<MseSink, "covers">,
  ): boolean {
    const s = this.state();
    if (!s || s.waitId === null || !this.waitingForMe()) return false;
    const key = `${s.config}:${s.seekId}:${s.waitId}`;
    if (key === this.plannedWait) return false;
    this.plannedWait = key;
    return (
      !!receiver &&
      !sink.covers(s.mediaTime, s.mediaTime + 0.05) &&
      !receiver.canAppendBefore(s.mediaTime)
    );
  }

  /** 等待者的解碼前綴與房主落點後兩秒都算急件。 */
  urgent(end: number, next: number): { from: number; to: number } | null {
    const s = this.state();
    if (!s || !this.waitingForMe()) return null;
    return {
      from: Math.min(next, s.mediaTime),
      to: Math.min(s.mediaTime + WAIT_READY.buffer, end),
    };
  }

  /** 每輪評估；更新 `readyWaitId`，需要時對 E 自發跳轉一次。 */
  evaluate(input: {
    config: number;
    receiver: Pick<EpochReceiver, "epoch" | "reachedEnd"> | null;
    sink: Pick<MseSink, "covers" | "appendIdle">;
    end: number;
    clockValid: boolean;
    sync: Pick<SyncDriver, "seekTo"> | null;
  }) {
    const s = this.state();
    if (!s || s.waitId === null || !input.receiver) {
      this.readyWaitId = null;
      return;
    }
    const now = this.now();
    this.readiness.update(
      `${input.config}:${input.receiver.epoch}:${s.seekId}:${s.waitId}`,
      now,
    );
    const E = s.mediaTime;
    const until = E + WAIT_READY.buffer;
    const buffered =
      until >= input.end
        ? input.receiver.reachedEnd && input.sink.appendIdle
        : input.sink.covers(E, until);
    const { ready, seekToExpected } = this.readiness.evaluate(
      now,
      input.clockValid,
      buffered,
    );
    if (seekToExpected) {
      this.readiness.seekIssued(now);
      input.sync?.seekTo(E);
    }
    this.readyWaitId = ready ? s.waitId : null;
  }

  /** 播放器提示：`self` = 自己在名單上，`others` = 等別人。 */
  notice(): "self" | "others" | null {
    const s = this.state();
    if (!s || s.waitingFor.length === 0) return null;
    return this.waitingForMe() ? "self" : "others";
  }
}
