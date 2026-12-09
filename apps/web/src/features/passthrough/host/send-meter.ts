/**
 * 第一、二層的實際上傳量（T-151 審查 P2，quality-levels.md §4「實際上傳」）：各連線 `pt-data` 的送出器
 * 每幀交給頻道就加進引擎的累計位元組（含幀標頭）；引擎每秒取樣一次累計值，取最近 3 秒的平均。
 * 以「交給頻道」計數，所以兩次取樣之間開了又關的頻道、小塊送到一半就關閉的頻道都算得到，也不會重複計算。
 * 暫停、觸及上水位停送時增量為 0，數字會在 3 秒內降到 0。
 */
export const SEND_WINDOW_MS = 3_000;

export class SendMeter {
  /** 累計交給 `pt-data` 的位元組（`count` 累加）。 */
  private total = 0;
  private seen = 0;
  private last: number | null = null;
  private samples: { since: number; at: number; bytes: number }[] = [];

  count(bytes: number) {
    this.total += bytes;
  }

  /**
   * 開始計時（引擎建立取樣計時器的當下）：之後交給頻道的位元組都算進第一個時間窗，
   * 不會因為第一次取樣前就送完而漏算（第四輪複審）。
   */
  start(now: number) {
    this.seen = this.total;
    this.last = now;
    this.samples = [];
  }

  /** 取樣一次並回傳最近 3 秒的送出位元率（bps）；沒有 `start` 過時第一次取樣只當起點，回傳 null。 */
  sample(now: number) {
    const bytes = this.total - this.seen;
    this.seen = this.total;
    const since = this.last;
    this.last = now;
    if (since === null) return null;
    this.samples.push({ since, at: now, bytes });
    this.samples = this.samples.filter((s) => now - s.at < SEND_WINDOW_MS);
    const span = now - this.samples[0]!.since;
    const total = this.samples.reduce((sum, s) => sum + s.bytes, 0);
    return span > 0 ? Math.round((total * 8 * 1000) / span) : null;
  }

  /** 沒有連線時停表：之後重新起算（停表期間的計數不算進下一段）。 */
  reset() {
    this.seen = this.total;
    this.last = null;
    this.samples = [];
  }
}
