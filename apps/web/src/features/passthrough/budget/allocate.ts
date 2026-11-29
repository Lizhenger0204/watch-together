/**
 * 房間預算分配（ADR 0007 附錄 C §5；未開種子式散布時）。位元率一律 bit/s。
 *
 * - `B = 房主選的上傳頻寬 × 0.7`，涵蓋全部上傳（DataChannel 與第三層 RTP）。
 * - 穩態預留（含 10% 協定開銷）：第一層 `1.1 b`、第二層 `1.1 (轉碼影像 + 原音軌)`、
 *   第三層 `1.1 (現行 P2P maxBitrate + 128 kbps)`。
 * - 依加入順序放進候選層，總預留超過 `0.8 B` 就改放下一層；第二層不可用時直接第三層。
 *   第三層一定放得下名額（總預留可能超過 B，照現行 P2P 軟限制只提示）。
 */
export type Tier = 1 | 2 | 3;

export const BUDGET = {
  uploadShare: 0.7,
  placeShare: 0.8,
  overhead: 1.1,
  liveAudioBps: 128_000,
  paceSteady: 1.5,
  paceCatchup: 6,
  minPaceBps: 8_000_000,
} as const;

export interface BudgetViewer {
  id: string;
  /** `max(能力允許的最高層, 降層紀錄)`。 */
  candidate: Tier;
  /** 尚未開播，或超前 < 5 秒。 */
  catchingUp: boolean;
}

export interface BudgetInput {
  uploadBps: number;
  /** 片源平均位元率（已含音軌）。 */
  sourceBps: number;
  /** 第二層轉碼影像位元率＋原音軌位元率；null = 第二層不可用（T-144 前）。 */
  transcodeBps: number | null;
  /** 第三層現行 P2P 的 maxBitrate。 */
  liveMaxBitrate: number;
  /** 依加入順序。 */
  viewers: readonly BudgetViewer[];
}

export interface BudgetSeat {
  id: string;
  tier: Tier;
  reserveBps: number;
  /** 第一、二層的配速；第三層為 null（由 WebRTC 頻寬估計自行調整）。 */
  rateBps: number | null;
}

export interface BudgetResult {
  budgetBps: number;
  totalReserveBps: number;
  /** 追趕餘額 A。 */
  spareBps: number;
  seats: BudgetSeat[];
}

export function reserveFor(tier: Tier, input: BudgetInput): number {
  if (tier === 1) return BUDGET.overhead * input.sourceBps;
  if (tier === 2) return BUDGET.overhead * (input.transcodeBps ?? 0);
  return BUDGET.overhead * (input.liveMaxBitrate + BUDGET.liveAudioBps);
}

export function allocateBudget(input: BudgetInput): BudgetResult {
  const budgetBps = input.uploadBps * BUDGET.uploadShare;
  const limit = BUDGET.placeShare * budgetBps;
  let total = 0;
  const placed: { viewer: BudgetViewer; tier: Tier; reserve: number }[] = [];
  for (const viewer of input.viewers) {
    let tier = viewer.candidate;
    for (;;) {
      if (tier === 2 && input.transcodeBps === null) tier = 3;
      const reserve = reserveFor(tier, input);
      if (tier === 3 || total + reserve <= limit) {
        placed.push({ viewer, tier, reserve });
        total += reserve;
        break;
      }
      tier = (tier + 1) as Tier;
    }
  }
  const spare = Math.max(0, budgetBps - total);
  const paced = placed.filter((p) => p.tier !== 3);
  const catching = paced.filter((p) => p.viewer.catchingUp);
  const sharers = catching.length > 0 ? catching : paced;
  const share = sharers.length > 0 ? spare / sharers.length : 0;
  const seats = placed.map(({ viewer, tier, reserve }): BudgetSeat => {
    if (tier === 3)
      return { id: viewer.id, tier, reserveBps: reserve, rateBps: null };
    const ceiling =
      reserve +
      (sharers.includes(placed.find((p) => p.viewer === viewer)!) ? share : 0);
    const b = input.sourceBps;
    let rate = viewer.catchingUp
      ? Math.min(ceiling, BUDGET.paceCatchup * b)
      : Math.min(BUDGET.paceSteady * b, ceiling);
    if (rate < BUDGET.minPaceBps && BUDGET.minPaceBps <= ceiling)
      rate = BUDGET.minPaceBps;
    return { id: viewer.id, tier, reserveBps: reserve, rateBps: rate };
  });
  return { budgetBps, totalReserveBps: total, spareBps: spare, seats };
}
