import type { SourceModel } from "../host/source-model";

/**
 * 第二層位元率保護（passthrough-transcode.md §4「自動安全上限」，T-151）。
 *
 * - `quantizer`：最近幾段平均超過安全上限 × 1.1 就把 QP 調高，回落到 × 0.75 以下時逐步調回目標 QP。
 * - 任一段封裝後超過 4 MiB：`quantizer` 調高 QP、`variable` 降低目標位元率，由呼叫端從入口重轉；
 *   重轉次數用完（或 QP 已到 H.264 上限）就放棄。
 */

/** 安全上限：最近幾段平均超過上限 × 1.1 時 QP + 2；低於 × 0.75 時逐步調回。 */
export const QP_GUARD = {
  window: 3,
  over: 1.1,
  under: 0.75,
  step: 2,
  maxQp: 45,
  /** 超過 4 MiB 時每次重轉的 QP 增量與次數；`variable` 模式改把目標位元率乘上 `shrink`。 */
  oversizeStep: 4,
  oversizeRetries: 3,
  shrink: 0.6,
  /** H.264 的 QP 上限。 */
  hardMaxQp: 51,
} as const;

/** 固定每個時段的預算，讓跳轉或重轉的順序不改變全片上限。 */
export function sourceSlotByteLimits(
  model: SourceModel,
  sourceVideoCap: number,
) {
  const { rows, video } = model.plan;
  if (rows.length === 0) return [];
  const rowsDuration = rows.at(-1)![1] - rows[0]![0];
  const { start, end } = model.timeline.interval;
  const totalBudget = (sourceVideoCap * (end - start)) / 8;
  const sourceBytes = video.reduce((sum, slice) => sum + slice.bytes, 0);
  return rows.map(([from, to], index) => {
    const timeShare = (to - from) / rowsDuration;
    const sizeShare = video[index]!.bytes / sourceBytes;
    // 依原始大小保留複雜場景的尖峰，並以時長保障低碼率片段仍有空間封裝與插入關鍵影格。
    return Math.floor(totalBudget * (0.75 * sizeShare + 0.25 * timeShare));
  });
}

export class RateGuard {
  /** 目前每格使用的 QP（安全上限可能調高）。 */
  qp: number;
  /** `variable` 模式的目標位元率；超過 4 MiB 時會降低。 */
  vbrBitrate: number;
  private maxVideoBitrate: number;
  private recentRates: number[] = [];

  constructor(
    private readonly targetQp: number,
    private readonly referenceBitrate: number,
    maxVideoBitrate: number,
  ) {
    this.qp = targetQp;
    this.maxVideoBitrate = maxVideoBitrate;
    this.vbrBitrate = Math.min(referenceBitrate, maxVideoBitrate);
  }

  /** 房主改上傳頻寬時更新安全上限；`variable` 的目標在下次重開編碼器時生效。 */
  setMaxVideoBitrate(bps: number) {
    this.maxVideoBitrate = bps;
    this.vbrBitrate = Math.min(this.referenceBitrate, bps);
    this.recentRates = [];
  }

  /** 一段轉完且大小合格：`quantizer` 模式依最近幾段平均調整之後的 QP。 */
  observe(bps: number, quantizer: boolean) {
    if (!quantizer) return;
    const recent = [...this.recentRates, bps].slice(-QP_GUARD.window);
    this.recentRates = recent;
    const avg = recent.reduce((sum, r) => sum + r, 0) / recent.length;
    if (
      avg > this.maxVideoBitrate * QP_GUARD.over &&
      this.qp < QP_GUARD.maxQp
    ) {
      this.qp = Math.min(QP_GUARD.maxQp, this.qp + QP_GUARD.step);
      this.recentRates = [];
    } else if (
      this.qp > this.targetQp &&
      recent.length >= QP_GUARD.window &&
      avg < this.maxVideoBitrate * QP_GUARD.under
    ) {
      this.qp -= 1;
      this.recentRates = [];
    }
  }

  /** 超過 4 MiB 或原片的片段預算時，調整參數重轉。 */
  shrinkAfterOversize(
    attempt: number,
    quantizer: boolean,
    overCap = 1,
  ): boolean {
    if (
      attempt >= QP_GUARD.oversizeRetries ||
      (quantizer && this.qp >= QP_GUARD.hardMaxQp)
    )
      return false;
    if (quantizer) {
      const step = Math.max(
        QP_GUARD.oversizeStep,
        Math.ceil(6 * Math.log2(overCap)),
      );
      this.qp = Math.min(QP_GUARD.hardMaxQp, this.qp + step);
    } else {
      const scale = Math.min(QP_GUARD.shrink, 0.9 / overCap);
      this.vbrBitrate = Math.max(1, Math.floor(this.vbrBitrate * scale));
    }
    return true;
  }
}
