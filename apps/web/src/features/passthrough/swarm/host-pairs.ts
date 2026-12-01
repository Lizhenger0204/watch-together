import type { ClientMessageOf, Member } from "@project/shared";
import type { SignalAck } from "../../../lib/signal";
import { neighborPairs } from "./topology";

export type SwarmHostRequest =
  | Omit<ClientMessageOf<"swarm:mode">, "reqId">
  | Omit<ClientMessageOf<"swarm:pair">, "reqId">
  | Omit<ClientMessageOf<"swarm:unpair">, "reqId">;

type Pair = {
  a: string;
  b: string;
  aConn: string;
  bConn: string;
  pairId: number;
  opened: Set<string>;
  timer: ReturnType<typeof setTimeout>;
};
type Request = (message: SwarmHostRequest) => Promise<SignalAck>;
type PeerConnectivity = (id: string) => boolean;

const PAIR_TIMEOUT = 15_000;

/** 房主的已登記配對。只有雙邊確認直連的配對才會供排程使用。 */
export class SwarmHostPairs {
  private currentLiveId: number | null = null;
  private members: readonly Member[] = [];
  private on = false;
  private serverOn = false;
  private queued = false;
  private running = false;
  private pairs = new Map<string, Pair>();
  private failed = new Set<string>();
  private excluded = new Set<string>();

  constructor(
    private readonly options: {
      request: Request;
      direct: PeerConnectivity;
      /** 這位收看者目前所在的散布群（config）；不參與（已降層、還沒有片源）時 undefined。 */
      group: (id: string) => number | undefined;
      mode: (on: boolean) => void;
      hint: (to: string, peer: string, pairId: number) => void;
      changed: () => void;
    },
  ) {}

  setEnabled(on: boolean) {
    if (this.on === on) return;
    this.on = on;
    if (!on) {
      this.options.mode(false);
      this.clearPairs();
    }
    this.update();
  }

  setLive(liveId: number | null) {
    if (this.currentLiveId === liveId) return;
    this.currentLiveId = liveId;
    this.serverOn = false;
    this.excluded.clear();
    this.options.mode(false);
    this.clearPairs();
    this.update();
  }

  setMembers(members: readonly Member[]) {
    this.members = members;
    const now = this.desired();
    for (const [key, pair] of this.pairs)
      if (!now.has(key)) this.drop(key, pair);
    this.update();
  }

  update() {
    this.queued = true;
    if (!this.running) void this.reconcile();
  }

  exclude(peer: string) {
    this.excluded.add(peer);
    for (const [key, pair] of this.pairs)
      if (pair.a === peer || pair.b === peer) this.drop(key, pair);
    this.update();
  }

  accept(from: string, peer: string, pairId: number, open: boolean) {
    for (const [key, p] of this.pairs) {
      if (
        p.pairId !== pairId ||
        !((p.a === from && p.b === peer) || (p.b === from && p.a === peer))
      )
        continue;
      if (!open) return this.drop(key, p, true);
      if (!this.options.direct(from)) return;
      p.opened.add(from);
      if (p.opened.size === 2) {
        clearTimeout(p.timer);
        this.options.changed();
      }
      return;
    }
  }

  direct(a: string, b: string): boolean {
    if (!this.options.direct(a) || !this.options.direct(b)) return false;
    return [...this.pairs.values()].some(
      (p) =>
        p.opened.size === 2 &&
        ((p.a === a && p.b === b) || (p.a === b && p.b === a)),
    );
  }

  private desired() {
    const available = this.members.filter(
      (member) =>
        member.online &&
        !this.excluded.has(member.memberId) &&
        member.role === "member" &&
        member.swarm &&
        member.connId &&
        this.options.direct(member.memberId),
    );
    const conn = new Map(available.map((m) => [m.memberId, m.connId!]));
    // 鄰居圖依 config 分群（附錄 D §1）：不同片源的人互相沒有可轉的資料。
    const groups = new Map<number, string[]>();
    for (const { memberId } of available) {
      const group = this.options.group(memberId);
      if (group === undefined) continue;
      groups.set(group, [...(groups.get(group) ?? []), memberId]);
    }
    return new Map(
      [...groups.values()]
        .flatMap((ids) => neighborPairs(ids))
        .map(([a, b]) => {
          const aConn = conn.get(a)!;
          const bConn = conn.get(b)!;
          return [
            [aConn, bConn].sort().join(":"),
            { a, b, aConn, bConn },
          ] as const;
        }),
    );
  }

  private clearPairs() {
    for (const p of this.pairs.values()) clearTimeout(p.timer);
    this.pairs.clear();
    this.failed.clear();
    this.options.changed();
  }

  private drop(key: string, pair: Pair, failed = false) {
    if (this.pairs.get(key) !== pair) return;
    this.pairs.delete(key);
    clearTimeout(pair.timer);
    if (failed) this.failed.add(key);
    this.options.changed();
    const { a, b, pairId } = pair;
    if (this.currentLiveId && this.serverOn)
      void this.options
        .request({ type: "swarm:unpair", a, b, pairId })
        .catch(() => {});
  }

  private async reconcile() {
    this.running = true;
    try {
      while (this.queued) {
        this.queued = false;
        await this.sync();
      }
    } finally {
      this.running = false;
    }
  }

  private async sync() {
    const liveId = this.currentLiveId;
    if (!liveId) return;
    if (this.serverOn !== this.on) {
      const on = this.on;
      try {
        await this.options.request({ type: "swarm:mode", on });
      } catch {
        return;
      }
      if (liveId !== this.currentLiveId) return;
      this.serverOn = on;
      this.options.mode(on && this.on);
    }
    if (!this.serverOn || !this.on) return;
    const desired = this.desired();
    for (const [key, pair] of this.pairs)
      if (!desired.has(key)) this.drop(key, pair);
    for (const [key, pair] of desired) {
      if (!this.on || liveId !== this.currentLiveId) return;
      if (this.pairs.has(key) || this.failed.has(key)) continue;
      let pairId: number | undefined;
      try {
        ({ pairId } = await this.options.request({
          type: "swarm:pair",
          ...pair,
          liveId,
        }));
      } catch {
        continue;
      }
      if (!pairId || !this.on || liveId !== this.currentLiveId) continue;
      const registered: Pair = {
        ...pair,
        pairId,
        opened: new Set(),
        timer: setTimeout(() => this.drop(key, registered, true), PAIR_TIMEOUT),
      };
      this.pairs.set(key, registered);
      if (!this.desired().has(key)) {
        this.drop(key, registered);
        continue;
      }
      this.options.hint(pair.a, pair.b, pairId);
      this.options.hint(pair.b, pair.a, pairId);
    }
  }
}
