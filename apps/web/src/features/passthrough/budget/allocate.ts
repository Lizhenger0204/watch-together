import { RELAY_MAX_BITRATE } from "@project/shared";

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
  /** 經 TURN（原片閘門關著，附錄 H）：不收原片，先扣第二層預留 `R_T`，放不下就第三層。 */
  relayed?: boolean;
}

export interface BudgetInput {
  uploadBps: number;
  /** 片源平均位元率（已含音軌）。 */
  sourceBps: number;
  /** 第二層轉碼影像位元率＋原音軌位元率；null = 第二層不可用（T-144 前）。 */
  transcodeBps: number | null;
  /** 第三層現行 P2P 的 maxBitrate。 */
  liveMaxBitrate: number;
  /** 原音軌位元率（經 TURN 的第二層：影像上限 8 Mbps＋音軌，附錄 H）；省略為 0。 */
  audioBps?: number;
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

/** 經 TURN 的第二層影像上限（附錄 H）；與第三層的上限同一個值。 */
export const RELAY_VIDEO_BPS = RELAY_MAX_BITRATE;

function relayTranscodeBps(input: BudgetInput): number | null {
  if (input.transcodeBps === null) return null;
  return Math.min(input.transcodeBps, RELAY_VIDEO_BPS + (input.audioBps ?? 0));
}

export function allocateBudget(input: BudgetInput): BudgetResult {
  const budgetBps = input.uploadBps * BUDGET.uploadShare;
  const limit = BUDGET.placeShare * budgetBps;
  let total = 0;
  const placed = new Map<
    BudgetViewer,
    { tier: Tier; reserve: number; relayed: boolean }
  >();
  // 1. 先扣經 TURN 收看者的固定預留 R_T（附錄 H）：第二層放得下就第二層，否則第三層。
  const relayBps = relayTranscodeBps(input);
  // 經 TURN 的第三層影像上限也是 8 Mbps。
  const relayLive = {
    ...input,
    liveMaxBitrate: Math.min(input.liveMaxBitrate, RELAY_VIDEO_BPS),
  };
  for (const viewer of input.viewers) {
    if (!viewer.relayed) continue;
    const t2 = relayBps === null ? null : BUDGET.overhead * relayBps;
    // 候選層照樣遵守（降層紀錄不會被升回第二層）；經 TURN 一律不給第一層。
    const tier: Tier =
      viewer.candidate <= 2 && t2 !== null && total + t2 <= limit ? 2 : 3;
    const reserve = tier === 2 ? t2! : reserveFor(3, relayLive);
    placed.set(viewer, { tier, reserve, relayed: true });
    total += reserve;
  }
  // 2. 其他人依加入順序放進候選層。
  for (const viewer of input.viewers) {
    if (viewer.relayed) continue;
    let tier = viewer.candidate;
    for (;;) {
      if (tier === 2 && input.transcodeBps === null) tier = 3;
      const reserve = reserveFor(tier, input);
      if (tier === 3 || total + reserve <= limit) {
        placed.set(viewer, { tier, reserve, relayed: false });
        total += reserve;
        break;
      }
      tier = (tier + 1) as Tier;
    }
  }
  const spare = Math.max(0, budgetBps - total);
  const paced = [...placed]
    .filter(([, p]) => p.tier !== 3 && !p.relayed)
    .map(([v]) => v);
  const catching = paced.filter((v) => v.catchingUp);
  const sharers = new Set(catching.length > 0 ? catching : paced);
  const share = sharers.size > 0 ? spare / sharers.size : 0;
  const seats = input.viewers.map((viewer): BudgetSeat => {
    const { tier, reserve, relayed } = placed.get(viewer)!;
    if (tier === 3)
      return { id: viewer.id, tier, reserveBps: reserve, rateBps: null };
    // 經 TURN 的第二層：配速就是預留（≤ 附錄 H 的 1.2 ×（影像目標＋音軌）上限），不給追趕倍數，
    // 也不分追趕餘額，所以全部配速合計不會超過 B。
    if (relayed)
      return { id: viewer.id, tier, reserveBps: reserve, rateBps: reserve };
    const b = tier === 1 ? input.sourceBps : input.transcodeBps!;
    const ceiling = reserve + (sharers.has(viewer) ? share : 0);
    let rate = viewer.catchingUp
      ? Math.min(ceiling, BUDGET.paceCatchup * b)
      : Math.min(BUDGET.paceSteady * b, ceiling);
    if (rate < BUDGET.minPaceBps && BUDGET.minPaceBps <= ceiling)
      rate = BUDGET.minPaceBps;
    return { id: viewer.id, tier, reserveBps: reserve, rateBps: rate };
  });
  return { budgetBps, totalReserveBps: total, spareBps: spare, seats };
}
