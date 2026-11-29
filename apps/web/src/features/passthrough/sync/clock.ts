/**
 * 對時（ADR 0007 附錄 C §1）：類 NTP，取有效期內 RTT 最小的樣本。
 * 時鐘 = `performance.timeOrigin + performance.now()`（毫秒），由呼叫端注入。
 */
export const CLOCK_WINDOW_MS = 60_000;
export const CLOCK_MAX_SAMPLES = 16;
export const CLOCK_BURST_COUNT = 8;
export const CLOCK_BURST_INTERVAL_MS = 50;
export const CLOCK_INTERVAL_MS = 2_000;

export interface ClockSample {
  rtt: number;
  /** 房主時鐘 − 本機時鐘。 */
  offset: number;
  at: number;
}

export class ClockSync {
  private samples: ClockSample[] = [];
  private burstLeft = CLOCK_BURST_COUNT;

  /** 頻道開啟、ICE restart 回到 connected、分頁回到前景時呼叫：清空樣本並重新密集量測。 */
  reset() {
    this.samples = [];
    this.burstLeft = CLOCK_BURST_COUNT;
  }

  /** `ping { t0 }` → `pong { t0, t1 }`，收到時本機時鐘為 t2。 */
  add(t0: number, t1: number, t2: number) {
    if (!(t2 >= t0)) return;
    this.samples.push({ rtt: t2 - t0, offset: t1 - (t0 + t2) / 2, at: t2 });
    if (this.samples.length > CLOCK_MAX_SAMPLES) this.samples.shift();
  }

  /** 有效樣本中 RTT 最小者；沒有有效樣本時 null（不追趕，只顯示「同步中」）。 */
  estimate(now: number): ClockSample | null {
    let best: ClockSample | null = null;
    for (const s of this.samples) {
      if (now - s.at > CLOCK_WINDOW_MS) continue;
      if (!best || s.rtt < best.rtt) best = s;
    }
    return best;
  }

  /** 送出一個 ping 之後，下一個 ping 要等多久。 */
  nextPingDelay(): number {
    if (this.burstLeft > 0) {
      this.burstLeft--;
      return CLOCK_BURST_INTERVAL_MS;
    }
    return CLOCK_INTERVAL_MS;
  }
}
