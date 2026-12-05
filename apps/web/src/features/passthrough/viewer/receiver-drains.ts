/** 舊請求可能跨定位世代排空，依同一條連線上遞增的 reqId 記帳。 */
export class ReceiverDrains {
  private pending = new Map<number, { from: string; deadline: number }>();

  add(reqId: number, from: string, deadline: number) {
    this.pending.set(reqId, { from, deadline });
  }

  blocks(from: string): boolean {
    for (const drain of this.pending.values())
      if (drain.from !== from) return true;
    return false;
  }

  acknowledge(reqId: number, from: string) {
    if (this.pending.get(reqId)?.from === from) this.pending.delete(reqId);
  }

  close(from: string) {
    for (const [id, drain] of this.pending)
      if (drain.from === from) this.pending.delete(id);
  }

  expire(now: number, closeData: ((from: string) => void) | undefined) {
    for (const drain of this.pending.values()) {
      if (now > drain.deadline) {
        drain.deadline = Infinity;
        closeData?.(drain.from);
      }
    }
  }
}
