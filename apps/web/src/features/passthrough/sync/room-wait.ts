/**
 * 房主端的全房等待（ADR 0007 附錄 I）。純邏輯：輸入收看端的 `status` 與房主操作，
 * 輸出要做的事（暫停、廣播名單、繼續）。時間（毫秒）由呼叫端注入。
 *
 * 呼叫端負責：只把 `(config, epoch)` 為目前值的 `status` 交進來；`participant` 依附錄 I §2
 * 判定；收到 `startWait`／`updateWait`／`resume`／`endWait` 時更新 `state` 並廣播。
 *
 * T-154（使用者 2026-12-12 決定）：只等、不降層。15 秒逾時只把人移出名單並冷卻 60 秒（同「略過」）；
 * 5 分鐘內第 3 次觸發不暫停全房、不加入名單（被拒絕的觸發不記次數）。兩者都讓他自己追趕，不會被降到即時轉播。
 */
export const ROOM_WAIT = {
  lagMs: 5_000,
  consecutive: 2,
  bufferSeconds: 2,
  perMemberMs: 15_000,
  repeatWindowMs: 5 * 60_000,
  repeatLimit: 3,
  /** 略過或 15 秒逾時移出後，這段時間內不能再觸發。 */
  skipCooldownMs: 60_000,
} as const;

export type WaitAction =
  | { type: "startWait"; waitId: number; waitingFor: string[] }
  | { type: "updateWait"; waitId: number; waitingFor: string[] }
  | { type: "resume"; waitId: number }
  | { type: "endWait"; waitId: number };

export interface WaitStatus {
  epoch: number;
  seekId: number;
  lagMs: number | null;
  readyWaitId: number | null;
}

export interface WaitContext {
  /** 房主 `<video>` 正在播放（沒有暫停、不在 seeking）。 */
  hostPlaying: boolean;
  ended: boolean;
  /** 房主目前的 `seekId`。 */
  seekId: number;
  /** 附錄 I §2 的參與者。 */
  participant: boolean;
}

interface MemberTrack {
  epoch: number;
  seekId: number;
  over: number;
  triggers: number[];
  cooldownUntil: number;
}

interface Listed {
  addedAt: number;
  ready: boolean;
  epoch: number;
}

export class RoomWaitController {
  private members = new Map<string, MemberTrack>();
  private list = new Map<string, Listed>();
  /** 本輪等待加入過的人：移出後在同一個 `waitId` 內不能再加入（不會拿到新的期限）。 */
  private joined = new Set<string>();
  private waitId = 0;
  private active = false;

  get waiting(): { waitId: number; waitingFor: string[] } | null {
    return this.active
      ? { waitId: this.waitId, waitingFor: [...this.list.keys()] }
      : null;
  }

  private member(id: string): MemberTrack {
    let m = this.members.get(id);
    if (!m) {
      m = {
        epoch: -1,
        seekId: -1,
        over: 0,
        triggers: [],
        cooldownUntil: -Infinity,
      };
      this.members.set(id, m);
    }
    return m;
  }

  status(
    now: number,
    memberId: string,
    report: WaitStatus,
    ctx: WaitContext,
  ): WaitAction[] {
    // 同一時刻成立時逾時優先於就緒（附錄 I §5）：先處理到期的人。
    const actions: WaitAction[] = this.tick(now);
    const m = this.member(memberId);
    // 舊 seekId 的回報不算；seekId、epoch 改變或沒有對時就清掉連續計數。
    if (report.seekId !== ctx.seekId) {
      m.over = 0;
      return actions;
    }
    if (
      report.seekId !== m.seekId ||
      report.epoch !== m.epoch ||
      report.lagMs === null
    )
      m.over = 0;
    m.seekId = report.seekId;
    m.epoch = report.epoch;
    const listed = this.list.get(memberId);
    // `newEpoch` 之後才到的舊回報不能改變名單或就緒狀態。
    if (listed && listed.epoch !== report.epoch) return actions;
    if (!ctx.participant) {
      m.over = 0;
      return actions.concat(this.remove(memberId));
    }
    if (listed) {
      listed.ready = this.active && report.readyWaitId === this.waitId;
      return this.resumeIfReady(actions);
    }
    if (report.lagMs === null) return actions;
    m.over = report.lagMs > ROOM_WAIT.lagMs ? m.over + 1 : 0;
    if (m.over < ROOM_WAIT.consecutive) return actions;
    if (now < m.cooldownUntil) {
      m.over = 0;
      return actions;
    }
    if (!this.active && (!ctx.hostPlaying || ctx.ended)) return actions;
    if (this.active && this.joined.has(memberId)) return actions;
    m.over = 0;
    m.triggers = m.triggers.filter((t) => now - t < ROOM_WAIT.repeatWindowMs);
    // 5 分鐘內已讓全房為他暫停 2 次：不暫停全房、不加入名單、不降層，讓他自己追趕。
    // 被拒絕的觸發不記次數，否則一直落後的人會被永久排除（附錄 I §7，T-154）。
    if (m.triggers.length >= ROOM_WAIT.repeatLimit - 1) return actions;
    m.triggers.push(now);
    const started = !this.active;
    if (started) {
      this.active = true;
      this.waitId++;
      this.joined.clear();
    }
    this.joined.add(memberId);
    this.list.set(memberId, {
      addedAt: now,
      ready: false,
      epoch: report.epoch,
    });
    if (started) {
      actions.push({
        type: "startWait",
        waitId: this.waitId,
        waitingFor: [...this.list.keys()],
      });
    } else {
      actions.push({
        type: "updateWait",
        waitId: this.waitId,
        waitingFor: [...this.list.keys()],
      });
    }
    return actions;
  }

  /** 計時（每秒或收到 status 時呼叫）：15 秒逾時移出名單、冷卻 60 秒，不降層（附錄 I §5，T-154）。 */
  tick(now: number): WaitAction[] {
    const actions: WaitAction[] = [];
    if (!this.active) return actions;
    let changed = false;
    for (const [id, entry] of [...this.list]) {
      if (now - entry.addedAt >= ROOM_WAIT.perMemberMs && !entry.ready) {
        this.list.delete(id);
        this.member(id).cooldownUntil = now + ROOM_WAIT.skipCooldownMs;
        changed = true;
      }
    }
    if (changed && this.list.size > 0)
      actions.push({
        type: "updateWait",
        waitId: this.waitId,
        waitingFor: [...this.list.keys()],
      });
    return this.resumeIfReady(actions);
  }

  /**
   * 房主送出 `reposition`、或收到這位收看者新 epoch 的 `ready` 時呼叫（附錄 F §2、I §5）：
   * 清掉就緒紀錄與連續計數，名單與期限不變；之後只採用這個 epoch 的 `status`。
   */
  newEpoch(memberId: string, epoch: number) {
    const m = this.member(memberId);
    m.over = 0;
    m.epoch = epoch;
    const listed = this.list.get(memberId);
    if (listed) {
      listed.ready = false;
      listed.epoch = epoch;
    }
  }

  /** 名單上的人離開、被踢、斷線、改第三層、按回「點擊開始觀看」（附錄 I §5）。 */
  remove(memberId: string): WaitAction[] {
    const actions: WaitAction[] = [];
    if (!this.list.delete(memberId) || !this.active) return actions;
    if (this.list.size > 0)
      actions.push({
        type: "updateWait",
        waitId: this.waitId,
        waitingFor: [...this.list.keys()],
      });
    return this.resumeIfReady(actions);
  }

  /** 「略過並繼續」或控制列的播放鍵。 */
  skip(now: number): WaitAction[] {
    if (!this.active) return [];
    for (const id of this.list.keys())
      this.member(id).cooldownUntil = now + ROOM_WAIT.skipCooldownMs;
    return this.finish("resume");
  }

  /** 「保持暫停」：暫停原因改成手動，不自動繼續。 */
  keepPaused(): WaitAction[] {
    return this.active ? this.finish("endWait") : [];
  }

  /** 等待中房主跳轉：取消等待（跳轉完成後由呼叫端繼續播放）。 */
  hostSeek(): WaitAction[] {
    return this.active ? this.finish("endWait") : [];
  }

  /** 房主重新開播（新的直播工作階段）：次數與等待全部歸零。 */
  reset() {
    this.members.clear();
    this.list.clear();
    this.active = false;
  }

  private resumeIfReady(actions: WaitAction[]): WaitAction[] {
    if (!this.active) return actions;
    if ([...this.list.values()].every((e) => e.ready))
      actions.push(...this.finish("resume"));
    return actions;
  }

  private finish(type: "resume" | "endWait"): WaitAction[] {
    const waitId = this.waitId;
    this.list.clear();
    this.active = false;
    return [{ type, waitId }];
  }
}
