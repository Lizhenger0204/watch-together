import type { HostPeerSession } from "../host/peer-session";
import { BUDGET } from "../budget/allocate";
import { swarmBudget, type SwarmBudgetGroup } from "./budget";

const WINDOW_MS = 10_000;
const SHORT_WINDOWS = 2;

type Relay = {
  /** 排程可用的上傳預算（bit/s，收看者選的 × 0.5）；暫停轉送時為 0。 */
  activeBps: number;
  /** 預算計算用：願意轉送的量（`reason: 'self'` 的暫停只是暫時的，仍計入）。 */
  willingBps: number;
  /** 回報不轉送的原因（`self`、`background`、`manual`……）。 */
  reason?: string;
};

/**
 * 開啟散布時的房間預算（ADR 0007 附錄 D §8）與短缺降層（§4 第 5 點）。
 * 每一群（config）依房主先直送、收看者補不足的部分分配；連續兩個規劃窗短缺就降一位。
 */
export class SwarmRoomBudget {
  private relays = new Map<string, Relay>();
  private joined = new Map<string, number>();
  private degraded = new Set<string>();
  private window = -1;
  private short = false;
  private streak = 0;
  private joinSeq = 0;

  constructor(
    private readonly env: {
      uploadBps(): number;
      liveBitrate(): number;
      sessions(): Iterable<[string, HostPeerSession]>;
      /** 能參與散布：直連、宣告過 `swarm:hello`。 */
      eligible(id: string, session: HostPeerSession): boolean;
    },
  ) {}

  reset() {
    this.relays.clear();
    this.degraded.clear();
    this.window = -1;
    this.short = false;
    this.streak = 0;
  }

  join(id: string) {
    if (!this.joined.has(id)) this.joined.set(id, ++this.joinSeq);
  }

  remove(id: string) {
    this.relays.delete(id);
    this.joined.delete(id);
    this.degraded.delete(id);
  }

  relay(id: string, on: boolean, upMbps: number, reason?: string) {
    const bps = upMbps * 500_000;
    const willing = on || reason === "self" ? bps : 0;
    this.relays.set(id, {
      activeBps: on ? bps : 0,
      willingBps: willing,
      reason,
    });
  }

  /** 排程時這位來源的上傳預算（bit/s）。 */
  capacity(id: string) {
    return this.relays.get(id)?.activeBps ?? 0;
  }

  isDegraded(id: string) {
    return this.degraded.has(id);
  }

  /** `R_fix = R3 + R_T`：第三層與經 TURN 的第二層直送（附錄 H）。 */
  fixedBps() {
    let fixed = 0;
    for (const [, session] of this.env.sessions()) {
      if (session.tier === "live")
        fixed += 1.1 * (this.env.liveBitrate() + 128_000);
      else if (session.link.path() === "relay" && session.currentSource)
        fixed += 1.1 * session.currentSource.bitrate;
    }
    return fixed;
  }

  compute() {
    const groups = new Map<number, SwarmBudgetGroup & { ids: string[] }>();
    const order = [...this.env.sessions()].sort(
      ([a], [b]) => (this.joined.get(a) ?? 0) - (this.joined.get(b) ?? 0),
    );
    for (const [id, session] of order) {
      const source = session.currentSource;
      if (!source || session.tier === "live" || !this.member(id, session))
        continue;
      let group = groups.get(source.config);
      if (!group) {
        group = { size: 0, mediaBps: source.bitrate, uploadBps: 0, ids: [] };
        groups.set(source.config, group);
      }
      group.size++;
      group.ids.push(id);
      group.uploadBps += this.relays.get(id)?.willingBps ?? 0;
    }
    const keys = [...groups.keys()];
    const result = swarmBudget(this.env.uploadBps(), this.fixedBps(), [
      ...groups.values(),
    ]);
    return {
      ...result,
      groups,
      group: (config: number) => result.allocations[keys.indexOf(config)],
    };
  }

  /** 這位收看者的配速；不在散布的群組（或已降層）時 undefined，改用附錄 C §5。 */
  rate(id: string, session: HostPeerSession, catchingUp: boolean) {
    const source = session.currentSource;
    if (!source || !this.member(id, session)) return;
    const result = this.compute();
    const group = result.group(source.config);
    if (!group || group.direct === 0) return;
    if (!group.sufficient) this.short = true;
    // 每人的送出配速：追趕時加上追趕餘額；穩態照附錄 C §4 的 1.5 倍（建立超前量）。
    // 房主的總量另由共用 token bucket（0.7 × 上傳 − R_fix）限制，所以這裡不會超過預算。
    const media = group.perViewerBps / BUDGET.overhead;
    return catchingUp
      ? group.perViewerBps + result.spareBps
      : Math.max(group.perViewerBps, BUDGET.paceSteady * media);
  }

  /**
   * 每則 status 呼叫一次。窗口結束時檢查短缺；連續兩窗短缺就挑上傳預算最小（不轉送的優先）、
   * 同分時最晚加入的一位降一層（附錄 D §4 第 5 點）。回傳被降層的 memberId。
   */
  tick(now: number): string | null {
    const window = Math.floor(now / WINDOW_MS);
    if (this.window === -1) this.window = window;
    if (window === this.window) return null;
    this.window = window;
    const result = this.compute();
    const short =
      this.short ||
      result.allocations.some((a) => a.direct > 0 && !a.sufficient);
    this.short = false;
    this.streak = short ? this.streak + 1 : 0;
    if (this.streak < SHORT_WINDOWS) return null;
    this.streak = 0;
    let pick: string | null = null;
    let key: [number, number] = [Infinity, -Infinity];
    for (const [config, group] of result.groups) {
      const allocation = result.group(config);
      if (!allocation || allocation.sufficient) continue;
      for (const id of group.ids) {
        const candidate: [number, number] = [
          this.relays.get(id)?.willingBps ?? 0,
          this.joined.get(id) ?? 0,
        ];
        if (
          candidate[0] < key[0] ||
          (candidate[0] === key[0] && candidate[1] > key[1])
        ) {
          key = candidate;
          pick = id;
        }
      }
    }
    if (pick) this.degraded.add(pick);
    return pick;
  }

  private member(id: string, session: HostPeerSession) {
    return !this.degraded.has(id) && this.env.eligible(id, session);
  }
}
