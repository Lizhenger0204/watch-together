/**
 * 第一、二層的實際上傳量（T-151 審查 P2，streaming.md §2「實際上傳」）：引擎每秒取各連線 `pt-data`
 * 送出器已交給頻道的位元組，算出增量，取最近 3 秒的平均。暫停、觸及上水位停送時增量為 0，
 * 數字會在 3 秒內降到 0；換 config 換了送出器時從新送出器的 0 起算。上次取樣還在、這次已不在清單的
 * 送出器（頻道關閉、連線離開）照樣結算最後一次增量，不會少算關閉前送出的那一段。
 */
export const SEND_WINDOW_MS = 3_000;

interface Counted {
  sentBytes: number;
}

export class SendMeter {
  private seen = new WeakMap<Counted, number>();
  /** 上次取樣看到的送出器：這次不在清單時再結算一次（收尾取樣）。 */
  private tracked = new Set<Counted>();
  private last: number | null = null;
  private samples: { since: number; at: number; bytes: number }[] = [];

  /** 取樣一次並回傳最近 3 秒的送出位元率（bps）；第一次取樣只當起點，回傳 null。 */
  sample(now: number, senders: Iterable<Counted | null | undefined>) {
    let bytes = 0;
    const current = new Set<Counted>();
    for (const sender of senders) if (sender) current.add(sender);
    for (const sender of new Set([...this.tracked, ...current])) {
      const prev = this.seen.get(sender) ?? 0;
      bytes += Math.max(0, sender.sentBytes - prev);
      this.seen.set(sender, sender.sentBytes);
    }
    this.tracked = current;
    const since = this.last;
    this.last = now;
    if (since === null) return null;
    this.samples.push({ since, at: now, bytes });
    this.samples = this.samples.filter((s) => now - s.at < SEND_WINDOW_MS);
    const span = now - this.samples[0]!.since;
    const total = this.samples.reduce((sum, s) => sum + s.bytes, 0);
    return span > 0 ? Math.round((total * 8 * 1000) / span) : null;
  }

  reset() {
    this.last = null;
    this.samples = [];
    this.tracked = new Set();
  }
}
