/**
 * 加入與跳轉的入口選擇（ADR 0007 附錄 C §3）。
 *
 * 模型：從入口 K 起送，經過 T 秒已送 `r·T / b` 秒的媒體；開播條件是已送量涵蓋
 * 「房主位置之後 X 秒」，`X = min(T_start, 片尾 − t)`（起播門檻，使用者決定 2026-12-02）。
 */
import { PACE } from "../budget/pace";

export const ENTRY_ESTIMATE_MAX_S = 10;

/** 未來入口候選（時間與該入口段長度，供 r ≤ ρ·b 時確保至少涵蓋一整個片段）。 */
export interface EntryCandidate {
  time: number;
  duration?: number;
  startS?: number;
}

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
  /** t 之後的候選未來入口（依時間遞增）；省略時只看 kn。 */
  nextEntries?: readonly EntryCandidate[];
  /** 起播門檻（秒），預設 4；`X = min(startS, 片尾 − t)`。 */
  startS?: number;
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

/** 收看端以完整片段附加：開播時超前量至少要涵蓋入口段＋這個餘量（秒），不論 r 是否 > ρ·b。 */
const FULL_SEGMENT_MARGIN_S = 0.35;

export function estimateEntry(input: EntryEstimateInput): EntryEstimate {
  const { t, rho, b, r, end, kp, kn } = input;
  const startS = input.startS ?? PACE.startS;
  const remaining = Math.max(0, end - t);
  const X = Math.min(startS, remaining);
  let tp = Infinity;
  if (kp !== null && r > rho * b) tp = ((t - kp + X) * b) / (r - rho * b);

  const candidates: readonly EntryCandidate[] =
    input.nextEntries && input.nextEntries.length > 0
      ? input.nextEntries
      : kn !== null
        ? [{ time: kn }]
        : [];

  const evalNext = (k: number, minBuffer: number, remAtK: number) => {
    if (!(rho > 0) || !(k > t)) return Infinity;
    const d = (k - t) / rho;
    if ((r * d) / b >= minBuffer) return d;
    if (r > rho * b) {
      const tFull = ((minBuffer - rho * d) * b) / (r - rho * b);
      const tEnd = (remAtK * b) / r;
      return Math.max(d, Math.min(tFull, tEnd));
    }
    return Infinity;
  };

  let tn = Infinity;
  let bestKn: number | null = null;
  if (rho > 0 && candidates.length > 0) {
    const pickBest = (preferFull: boolean) => {
      let bestTime = Infinity;
      let bestEntry: number | null = null;
      for (const c of candidates) {
        // 未來入口的起播門檻依「該候選入口的預計開播位置」截到片尾，避免片尾可播入口被誤判降層。
        const remAtK = Math.max(0, end - c.time);
        const xk = Math.min(c.startS ?? startS, remAtK);
        const minBuf =
          preferFull && c.duration !== undefined
            ? Math.min(Math.max(xk, c.duration + FULL_SEGMENT_MARGIN_S), remAtK)
            : xk;
        const sec = evalNext(c.time, minBuf, remAtK);
        if (sec < bestTime) {
          bestTime = sec;
          bestEntry = c.time;
        }
      }
      return { bestTime, bestEntry };
    };
    const preferred = pickBest(true);
    if (preferred.bestTime <= ENTRY_ESTIMATE_MAX_S) {
      tn = preferred.bestTime;
      bestKn = preferred.bestEntry;
    } else {
      const fallback = pickBest(false);
      tn = fallback.bestTime;
      bestKn = fallback.bestEntry;
    }
  }
  if (input.waitExempt) return { tp, tn, entry: kp, seconds: tp };
  const useNext = tn < tp;
  const seconds = useNext ? tn : tp;
  const tooSlow = !Number.isFinite(seconds) || seconds > ENTRY_ESTIMATE_MAX_S;
  return { tp, tn, entry: tooSlow ? null : useNext ? bestKn : kp, seconds };
}
