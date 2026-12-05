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
  /** 短缺時降層的人 → 當時的 config（換到別的 config 後重新參與那一群）。 */
  private degraded = new Map<string, number>();
  private window = -1;
  private short = false;
  /** 這個規劃窗每群要送的量與靠房主補送的量（bytes）。 */
  private fallback = new Map<number, { total: number; host: number }>();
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
    this.fallback.clear();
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

  isDegraded(id: string, session: HostPeerSession) {
    const config = this.degraded.get(id);
    return config !== undefined && config === session.currentSource?.config;
  }

  /**
   * `R_fix = R3 + R_T`（附錄 H）：第三層，以及不在任何散布群、正由房主整份直送的第一／二層
   * （經 TURN、沒宣告 `swarm:hello`、降層後還留在原 config 等第二層）。還在協商的人不算。
   */
  fixedBps() {
    let fixed = 0;
    for (const [id, session] of this.env.sessions()) {
      if (session.tier === "live")
        fixed += BUDGET.overhead * (this.env.liveBitrate() + 128_000);
      else if (
        session.tier !== "pending" &&
        session.currentSource &&
        !this.member(id, session)
      )
        fixed += BUDGET.overhead * session.currentSource.bitrate;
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

  /** 這位收看者的配速上限；不在散布的群組（或已降層）時 undefined，改用附錄 C §5。 */
  rate(id: string, session: HostPeerSession, catchingUp: boolean) {
    const source = session.currentSource;
    if (!source || !this.member(id, session)) return;
    const result = this.compute();
    const group = result.group(source.config);
    if (!group || group.direct === 0) return;
    if (!group.sufficient) this.short = true;
    if (!catchingUp) return group.perViewerBps;
    // 追趕餘額由所有正在快速補的散布收看者平分，不把同一份餘額重複算給多人（附錄 C §5、D §8）。
    let fillers = 0;
    for (const [otherId, otherSession] of this.env.sessions()) {
      if (
        !otherSession.currentSource ||
        otherSession.tier === "live" ||
        !this.member(otherId, otherSession)
      )
        continue;
      if (otherId === id ? catchingUp : Boolean(otherSession.catchingUp))
        fillers++;
    }
    return group.perViewerBps + result.spareBps / Math.max(1, fillers);
  }

  /** 排完一段一軌：`totalBytes` 是這群要收的量，`hostBytes` 是找不到來源、由房主補送的量。 */
  planned(config: number, totalBytes: number, hostBytes: number) {
    const f = this.fallback.get(config) ?? { total: 0, host: 0 };
    f.total += totalBytes;
    f.host += hostBytes;
    this.fallback.set(config, f);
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
    // 短缺：預算不夠，或補送超過追趕餘額 A、超過這群要送的一半（附錄 D §4 第 5 點、§8 第 4 點）。
    const spare = (result.spareBps * WINDOW_MS) / 8000;
    const shortGroups = new Set<number>();
    let fellBack = false;
    for (const config of result.groups.keys()) {
      const f = this.fallback.get(config);
      const over =
        !!f && f.host > 0 && (f.host > spare || f.host * 2 > f.total);
      fellBack ||= over;
      if (over || result.group(config)?.sufficient === false)
        shortGroups.add(config);
    }
    this.fallback.clear();
    const short =
      this.short ||
      fellBack ||
      result.allocations.some((a) => a.direct > 0 && !a.sufficient);
    this.short = false;
    this.streak = short ? this.streak + 1 : 0;
    if (this.streak < SHORT_WINDOWS) return null;
    this.streak = 0;
    let pick: [string, number] | null = null;
    let key: [number, number] = [Infinity, -Infinity];
    for (const [config, group] of result.groups) {
      if (!shortGroups.has(config)) continue;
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
          pick = [id, config];
        }
      }
    }
    if (!pick) return null;
    this.degraded.set(...pick);
    return pick[0];
  }

  private member(id: string, session: HostPeerSession) {
    return !this.isDegraded(id, session) && this.env.eligible(id, session);
  }
}
