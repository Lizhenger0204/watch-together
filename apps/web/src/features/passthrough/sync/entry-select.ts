/**
 * 加入與跳轉的入口選擇（ADR 0007 附錄 C §3）。
 *
 * 模型：從入口 K 起送，經過 T 秒已送 `r·T / b` 秒的媒體；開播條件是已送量涵蓋
 * 「房主位置之後 X 秒」，`X = min(1, 片尾 − t)`。
 */
export const ENTRY_ESTIMATE_MAX_S = 10;

export interface EntryEstimateInput {
  /** 房主目前媒體時間（秒）。 */
  t: number;
  /** 房主播放速率，暫停時 0。 */
  rho: number;
  /** 片源位元率與這位收看者此刻的追趕速率（bit/s）。 */
  b: number;
  r: number;
  end: number;
  /** 前一個入口（≤ t）與下一個入口（> t），沒有時 null。 */
  kp: number | null;
  kn: number | null;
  /** 全房等待名單上的人：不因估計 > 10 秒或 ∞ 降層，入口一律 Kp（附錄 C §3、I §5）。 */
  waitExempt?: boolean;
}

export interface EntryEstimate {
  tp: number;
  tn: number;
  /** 選中的入口；null = 兩者都追不上，降一層。 */
  entry: number | null;
  /** 選中入口的估計開播時間（秒）。 */
  seconds: number;
}

export function estimateEntry(input: EntryEstimateInput): EntryEstimate {
  const { t, rho, b, r, end, kp, kn } = input;
  const X = Math.min(1, Math.max(0, end - t));
  let tp = Infinity;
  if (kp !== null && r > rho * b) tp = ((t - kp + X) * b) / (r - rho * b);
  let tn = Infinity;
  if (kn !== null && rho > 0) {
    const d = (kn - t) / rho;
    if ((r * d) / b >= X) tn = d;
    else if (r > rho * b) tn = ((X - rho * d) * b) / (r - rho * b);
  }
  if (input.waitExempt) return { tp, tn, entry: kp, seconds: tp };
  const useNext = tn < tp;
  const seconds = useNext ? tn : tp;
  const tooSlow = !Number.isFinite(seconds) || seconds > ENTRY_ESTIMATE_MAX_S;
  return { tp, tn, entry: tooSlow ? null : useNext ? kn : kp, seconds };
}
