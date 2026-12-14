/**
 * 預處理進度與剩餘時間估算（docs/specs/passthrough-preprocess.md §4、§6）。
 *
 * 剩餘時間以最近 10 秒的處理速度估算，開始 10 秒內只顯示百分比。
 */

const WINDOW_MS = 10_000;

export interface PreprocessProgress {
  /** 0～100 整數百分比。 */
  percent: number;
  /** 預估剩餘秒數；開始 10 秒內或速度為 0 時 null（只顯示百分比）。 */
  remainingSeconds: number | null;
  width: number;
  height: number;
}

export class ProgressEstimator {
  private readonly samples: { at: number; done: number }[];
  private lastMilestone = 0;

  constructor(
    private readonly total: number,
    private readonly startedAt: number,
    private readonly width: number,
    private readonly height: number,
  ) {
    this.samples = [{ at: startedAt, done: 0 }];
  }

  /** 更新已完成影格數，回傳最新進度與是否跨過下一個 10% 里程碑（供 `ptLog`）。 */
  update(
    done: number,
    now: number,
  ): {
    progress: PreprocessProgress;
    milestone: number | null;
    framesPerSec: number | null;
  } {
    const clamped = Math.max(0, Math.min(this.total, done));
    const percent =
      this.total > 0
        ? Math.min(100, Math.floor((clamped * 100) / this.total))
        : 0;
    this.samples.push({ at: now, done: clamped });
    while (this.samples.length > 2 && this.samples[1]!.at <= now - WINDOW_MS) {
      this.samples.shift();
    }
    const anchor = this.samples[0]!;
    const dtSec = (now - anchor.at) / 1000;
    const dFrames = clamped - anchor.done;
    const framesPerSec = dtSec > 0 && dFrames > 0 ? dFrames / dtSec : null;
    const elapsedMs = now - this.startedAt;
    const remainingSeconds =
      elapsedMs < WINDOW_MS || framesPerSec === null
        ? null
        : Math.max(0, Math.ceil((this.total - clamped) / framesPerSec));

    let milestone: number | null = null;
    const nextDecile = Math.floor(percent / 10) * 10;
    if (nextDecile > this.lastMilestone && nextDecile > 0) {
      this.lastMilestone = nextDecile;
      milestone = nextDecile;
    }

    return {
      progress: {
        percent,
        remainingSeconds,
        width: this.width,
        height: this.height,
      },
      milestone,
      framesPerSec,
    };
  }
}

/** 格式化房主看到的預處理狀態文字（例如「影片處理中 42%（約剩 12 分鐘）」）。 */
export function formatPreprocessStatus(progress: PreprocessProgress): string {
  if (progress.remainingSeconds === null) {
    return `影片處理中 ${progress.percent}%`;
  }
  const sec = progress.remainingSeconds;
  const eta =
    sec >= 60
      ? `${Math.ceil(sec / 60)} 分鐘`
      : `${Math.max(1, Math.ceil(sec))} 秒`;
  return `影片處理中 ${progress.percent}%（約剩 ${eta}）`;
}
