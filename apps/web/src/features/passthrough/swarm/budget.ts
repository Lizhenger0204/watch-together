import { BUDGET } from "../budget/allocate";

export type SwarmBudgetGroup = {
  size: number;
  mediaBps: number;
  uploadBps: number;
};

/** ADR 0007 附錄 D §8。群組以房主放入穩態預算的順序傳入。 */
export function swarmBudget(
  hostUploadBps: number,
  fixedBps: number,
  groups: readonly SwarmBudgetGroup[],
) {
  const budgetBps = hostUploadBps * BUDGET.uploadShare;
  const steadyLimit = budgetBps * BUDGET.placeShare;
  let totalBps = fixedBps;
  const allocations = groups.map((group) => {
    const perViewerBps = BUDGET.overhead * group.mediaBps;
    const direct = Math.min(
      group.size,
      Math.max(0, Math.floor((steadyLimit - totalBps) / perViewerBps)),
    );
    const hostBps = direct * perViewerBps;
    const relayBps = (group.size - direct) * perViewerBps;
    const requiredBps = relayBps * BUDGET.overhead;
    totalBps += hostBps;
    return {
      direct,
      perViewerBps,
      hostBps,
      relayBps,
      requiredBps,
      sufficient: direct > 0 && group.uploadBps >= requiredBps,
    };
  });
  return {
    budgetBps,
    totalBps,
    spareBps: Math.max(0, budgetBps - totalBps),
    allocations,
  };
}
