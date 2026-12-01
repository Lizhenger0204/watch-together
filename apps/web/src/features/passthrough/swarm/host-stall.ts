/**
 * 「卡住」的來源停派 60 秒（ADR 0007 附錄 D §4）。只採計可驗證的進度證據：
 * - 他回報某筆有效指派 `pendingBytes > 0`（已收到請求、手上已有）但 `sentBytes` 3 秒沒前進；
 * - 60 秒內兩位以上不同的接收者對他的有效指派回報 `where { reason: 'timeout' }`；
 * 他自己回報 `buffering` 或暫停轉送時只在那段期間不當來源（呼叫端看最新狀態），不另計 60 秒。
 */
export const STALL = {
  pauseMs: 60_000,
  progressMs: 3000,
  timeoutWindowMs: 60_000,
};

export type GrantProgress = {
  grantId: number;
  pendingBytes: number;
  sentBytes: number;
};

export class SwarmStall {
  private until = new Map<string, number>();
  /** grantId → 上次 `sentBytes` 前進（或沒有待送）的時間。 */
  private progress = new Map<number, { sent: number; at: number }>();
  private timeouts = new Map<string, { to: string; at: number }[]>();

  reset() {
    this.until.clear();
    this.progress.clear();
    this.timeouts.clear();
  }

  remove(peer: string) {
    this.until.delete(peer);
    this.timeouts.delete(peer);
  }

  allowed(peer: string, now: number) {
    const until = this.until.get(peer);
    if (until === undefined) return true;
    if (now < until) return false;
    this.until.delete(peer);
    return true;
  }

  /**
   * 來源的 status。`valid(grantId)` = 這筆是房主發給他、仍有效的指派。
   * 回傳 true = 這次判定卡住（呼叫端撤銷他當來源的指派）。
   */
  status(
    peer: string,
    grants: readonly GrantProgress[],
    valid: (grantId: number) => boolean,
    now: number,
  ) {
    let stuck = false;
    for (const g of grants) {
      if (!valid(g.grantId)) continue;
      const last = this.progress.get(g.grantId);
      if (g.pendingBytes === 0 || !last || g.sentBytes > last.sent)
        this.progress.set(g.grantId, { sent: g.sentBytes, at: now });
      else if (now - last.at >= STALL.progressMs) stuck = true;
    }
    for (const [id, p] of this.progress)
      if (now - p.at > STALL.pauseMs) this.progress.delete(id);
    return stuck && this.pause(peer, now);
  }

  /** 接收者 `to` 對 `peer` 的有效指派回報逾時；60 秒內第二位不同的接收者就停派。 */
  timeout(peer: string, to: string, now: number) {
    const recent = (this.timeouts.get(peer) ?? []).filter(
      (t) => now - t.at < STALL.timeoutWindowMs && t.to !== to,
    );
    recent.push({ to, at: now });
    this.timeouts.set(peer, recent);
    return recent.length >= 2 && this.pause(peer, now);
  }

  private pause(peer: string, now: number) {
    const was = !this.allowed(peer, now);
    this.until.set(peer, now + STALL.pauseMs);
    this.timeouts.delete(peer);
    return !was;
  }
}
