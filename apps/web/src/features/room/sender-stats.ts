import type { TransportStats } from "../transport";
import { EncoderHealthTracker } from "./encoder-health";
import type { SessionTimers } from "./viewer-session";

/**
 * 房主第三層各 video sender 的統計：「編碼跟不上」提示（EncoderHealthTracker，streaming.md §2）
 * 與實際上傳（T-151：各 sender 最近一次取樣的 outbound-rtp 位元率加總，全部收看者）。
 */
export class SenderStats {
  private readonly health: EncoderHealthTracker;
  private readonly kbps = new Map<string, number>();
  /** 第三層實際上傳合計（bps）；暫停時為 0，沒有 sender 時為 null。 */
  sendBps: number | null = null;

  constructor(
    private readonly hooks: {
      timers: SessionTimers;
      now: () => number;
      changed: () => void;
    },
  ) {
    this.health = new EncoderHealthTracker(hooks);
  }

  get lagging(): boolean {
    return this.health.lagging;
  }

  observe(
    senderId: string,
    stats: Pick<
      TransportStats,
      "framesPerSecond" | "qualityLimitationReason" | "bitrateKbps"
    >,
    targetFps: number | null,
  ): void {
    this.kbps.set(senderId, Math.max(0, stats.bitrateKbps));
    this.health.observe(senderId, stats, targetFps);
    this.refresh();
  }

  removeSender(senderId: string): void {
    this.kbps.delete(senderId);
    this.health.removeSender(senderId);
    this.refresh();
  }

  /** 停播、換畫質或換編碼器時清除「編碼跟不上」的提示與累計時間（送出位元率保留）。 */
  reset(): void {
    this.health.reset();
  }

  /** 傳輸層拆掉時連送出位元率一起清除（不另外通知，畫面在下一次 publish 更新）。 */
  clear(): void {
    this.health.reset();
    this.kbps.clear();
    this.sendBps = null;
  }

  private refresh(): void {
    let total = 0;
    for (const kbps of this.kbps.values()) total += kbps;
    const next = this.kbps.size > 0 ? Math.round(total * 1000) : null;
    if (this.sendBps === next) return;
    this.sendBps = next;
    this.hooks.changed();
  }
}
