import type { SourceModel } from "../host/source-model";

/**
 * 第二層位元率保護（passthrough-transcode.md §4「自動安全上限」，T-151）。
 *
 * - `quantizer`：最近幾段平均超過安全上限 × 1.1 就把 QP 調高，回落到 × 0.75 以下時逐步調回目標 QP。
 * - 任一段封裝後超過 4 MiB 或片段預算（等級上限，T-154）：`quantizer` 調高 QP、`variable` 降低目標位元率，由呼叫端從入口重轉；
 *   一直重轉到合格，或 QP 已到 H.264 上限 51（`variable` 已到 `minVbr`）才放棄（使用者 2026-12-12 決定的方案 D）。
 */

/** 安全上限：最近幾段平均超過上限 × 1.1 時 QP + 2；低於 × 0.75 時逐步調回。 */
export const QP_GUARD = {
  window: 3,
  over: 1.1,
  under: 0.75,
  step: 2,
  maxQp: 45,
  /** 超過 4 MiB 或片段預算時每次重轉的最小 QP 增量；`variable` 模式改把目標位元率乘上 `shrink`。 */
  oversizeStep: 4,
  shrink: 0.6,
  /** H.264 的 QP 上限。 */
  hardMaxQp: 51,
  /** `variable` 重轉時目標位元率的下限（bps）；到了就不再重轉（片段預算盡力而為，T-154）。 */
  minVbr: 100_000,
  /**
   * 重轉後大小仍 > 上一次 × 此值，視為「一步步調縮不了多少」（每格固定開銷占大半等），
   * 下一次直接跳到 QP 51（`variable` 為 `minVbr`），免得一步步重轉拖慢試轉（T-154）。
   */
  ineffectiveShrink: 0.9,
} as const;

/**
 * 固定每個時段的預算，讓跳轉或重轉的順序不改變全片上限（T-150「原片」，T-154 起五個等級共用）。
 * 全片預算 = `videoCap`（等級上限，影像 bps）× 片長；各段合計不超過全片預算。
 */
export function sourceSlotByteLimits(model: SourceModel, videoCap: number) {
  const { rows, video } = model.plan;
  if (rows.length === 0) return [];
  const rowsDuration = rows.at(-1)![1] - rows[0]![0];
  const { start, end } = model.timeline.interval;
  const totalBudget = (videoCap * (end - start)) / 8;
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
  /** 最近幾段用掉的片段預算比例（沒有片段預算時記 0）。 */
  private recentUsage: number[] = [];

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
    this.resetWindow();
  }

  /**
   * 一段轉完且大小合格：`quantizer` 模式依最近幾段平均調整之後的 QP。
   * `usage` = 這段封裝後大小 ÷ 這段的片段預算（沒有片段預算時 undefined）。T-154：調回 QP 也要求最近幾段
   * 平均用掉的預算 < 75%，免得 QP 調回起點後又超出預算、每幾段就重轉一次。
   */
  observe(bps: number, quantizer: boolean, usage?: number) {
    if (!quantizer) return;
    const recent = [...this.recentRates, bps].slice(-QP_GUARD.window);
    this.recentRates = recent;
    const recentUsage = [...this.recentUsage, usage ?? 0].slice(
      -QP_GUARD.window,
    );
    this.recentUsage = recentUsage;
    const avg = recent.reduce((sum, r) => sum + r, 0) / recent.length;
    const avgUsage =
      recentUsage.reduce((sum, r) => sum + r, 0) / recentUsage.length;
    if (
      avg > this.maxVideoBitrate * QP_GUARD.over &&
      this.qp < QP_GUARD.maxQp
    ) {
      this.qp = Math.min(QP_GUARD.maxQp, this.qp + QP_GUARD.step);
      this.resetWindow();
    } else if (
      this.qp > this.targetQp &&
      recent.length >= QP_GUARD.window &&
      avg < this.maxVideoBitrate * QP_GUARD.under &&
      avgUsage < QP_GUARD.under
    ) {
      this.qp -= 1;
      this.resetWindow();
    }
  }

  private resetWindow() {
    this.recentRates = [];
    this.recentUsage = [];
  }

  /**
   * 超過 4 MiB 或片段預算（等級上限）時，調整參數重轉；已到 QP 51（`variable` 已到 `minVbr`）時回 false。
   * `ineffective`：上一次重轉沒有明顯變小（見 `ineffectiveShrink`），直接跳到上限。
   * 調高的 QP 會留給之後的段，由 `observe` 在預算用量回落後逐步調回。
   */
  shrinkAfterOversize(
    quantizer: boolean,
    overCap = 1,
    ineffective = false,
  ): boolean {
    if (
      (quantizer && this.qp >= QP_GUARD.hardMaxQp) ||
      (!quantizer && this.vbrBitrate <= QP_GUARD.minVbr)
    )
      return false;
    if (quantizer) {
      const step = ineffective
        ? QP_GUARD.hardMaxQp
        : Math.max(QP_GUARD.oversizeStep, Math.ceil(6 * Math.log2(overCap)));
      this.qp = Math.min(QP_GUARD.hardMaxQp, this.qp + step);
    } else {
      const scale = ineffective ? 0 : Math.min(QP_GUARD.shrink, 0.9 / overCap);
      this.vbrBitrate = Math.max(
        QP_GUARD.minVbr,
        Math.floor(this.vbrBitrate * scale),
      );
    }
    return true;
  }
}
