/**
 * 收看端播放狀態機（ADR 0007 附錄 C §2）。純邏輯：輸入目前的快照，輸出要對 `<video>` 做的事。
 * 驅動端每 100 ms、收到 `state`、`seeked`、`updateend`、計時器到期時呼叫 `evaluate`。
 *
 * - 跳轉不帶意圖代號，只記下發出時的 `(config, epoch, seekId)`；`seeked` 或逾時一律重新評估，
 *   識別已改變時這次跳轉的結果不計入對齊判斷（由驅動端用 `seekKey` 比對）。
 * - hold 只是「暫停並在 drift / R 秒後重新評估」；意圖改變（`config`／`epoch` 改變、
 *   `playing` 改變、`R` 改變）時作廢未到期的 hold 喚醒。
 */
export const SYNC = {
  deadZone: 0.015,
  holdMin: 0.08,
  lagSeek: 0.3,
  leadSeek: 3,
  rateLimit: 0.05,
  rateGain: 0.5,
  seekInterval: 1_000,
  seekLeadMax: 1,
  seekTimeout: 5_000,
  hostPausedTolerance: 0.05,
  needBuffer: 0.5,
  /** 起播門檻（秒）：本 epoch 還沒開始播、或剛因缺資料暫停時（使用者決定 2026-12-02）。 */
  startBuffer: 4,
  seekFailuresForStuck: 2,
} as const;

export type MachineStateName =
  | "notReady"
  | "seekTimeout"
  | "seeking"
  | "ended"
  | "hostPaused"
  | "waitData"
  | "seek"
  | "hold"
  | "play";

export type Command =
  | { type: "pause" }
  | { type: "play" }
  | { type: "rate"; value: number }
  | { type: "seek"; to: number }
  | { type: "wake"; at: number };

export interface PlaybackInput {
  now: number;
  /** 本 `(config, epoch)` 已收到入口資料。 */
  hasEntryData: boolean;
  /** 有有效對時樣本。 */
  clockValid: boolean;
  hostPlaying: boolean;
  hostEnded: boolean;
  /** 房主 `rate`。 */
  rate: number;
  /** 應在時間（秒）。 */
  expected: number;
  /** 收看端畫面時間（秒）。 */
  display: number;
  paused: boolean;
  playbackRate: number;
  /** 共同有效區間終點與一格的長度（秒）。 */
  end: number;
  frame: number;
  /** 最後一個有效影格的呈現時間（秒，由片段表與樣本表算出）；跳轉落點與片尾都以它為上限。 */
  lastFrame: number;
  /** 從 `at` 起需要的緩衝（門檻 `seconds`，依 C §1「片尾」截到 end，位置本身要有兩軌資料）是否已齊。 */
  hasBuffer(at: number, seconds: number): boolean;
  /** F §2「片尾」：本 epoch 從入口到最後一段每一軌都已附加。 */
  endReached: boolean;
  /** 目前跳轉的識別（`config:epoch:seekId:waitId`，附錄 C §2；識別改變時跳轉結果不計入對齊與就緒）。 */
  seekKey: string;
  /** 目前的定位世代（`config:epoch`）：回報 stuck 之後，換了世代才再嘗試跳轉。 */
  epochKey: string;
  /** 房主跳轉序號（`state.seekId`）；變更時即使沿用同一個 epoch 也要重新套用起播門檻。省略時取 `seekKey` 第 3 段。 */
  seekId?: number;
  /** 依落點求局部起播門檻，預設 4 秒。 */
  startBuffer?(at: number): number;
}

export interface Decision {
  state: MachineStateName;
  commands: Command[];
  /** 本次評估回報給房主的狀態（`status.state` 的一部分）。 */
  report: "buffering" | "stuck" | null;
  /** `waitData` 時狀態機此刻等待的範圍（`[E, E + 0.5)` 或跳轉落點 `[S, S + 0.5)`），給請求規劃（附錄 F §2）。 */
  waitRange: { from: number; to: number } | null;
}

interface PendingSeek {
  startedAt: number;
  to: number;
  key: string;
  /** 發出這次跳轉時的定位世代：失敗次數與 stuck 都只算在這個世代。 */
  epochKey: string;
}

export class PlaybackMachine {
  private seekInFlight: PendingSeek | null = null;
  private failures = 0;
  private lastSeekAt = -Infinity;
  private seekLead = 0;
  private holdWake: { intent: string; at: number } | null = null;
  private intent = "";
  private endedSeekDone = false;
  private stuckEpoch: string | null = null;
  /** 已達起播門檻的定位世代；缺資料暫停時清掉，下次要重新攢到 4 秒。 */
  private primed: string | null = null;
  private failureEpoch = "";

  /** 意圖改變（附錄 C §2）：作廢 hold 喚醒。 */
  setIntent(intent: string) {
    if (intent === this.intent) return;
    this.intent = intent;
    this.holdWake = null;
    this.endedSeekDone = false;
  }

  /** `seeked` 事件。回傳這次跳轉是否屬於目前的識別（可計入對齊）。 */
  seeked(now: number, key: string): boolean {
    const seek = this.seekInFlight;
    if (!seek) return false;
    this.seekInFlight = null;
    this.failures = 0;
    this.seekLead = Math.min(
      SYNC.seekLeadMax,
      Math.max(0, (now - seek.startedAt) / 1000 + 0.05),
    );
    return seek.key === key;
  }

  get pendingSeek(): Readonly<PendingSeek> | null {
    return this.seekInFlight;
  }

  private startSeek(input: PlaybackInput, to: number, commands: Command[]) {
    this.seekInFlight = {
      startedAt: input.now,
      to,
      key: input.seekKey,
      epochKey: input.epochKey,
    };
    this.lastSeekAt = input.now;
    commands.push({ type: "seek", to });
  }

  isPrimed(key: string): boolean {
    return this.primed === key;
  }

  evaluate(input: PlaybackInput): Decision {
    const commands: Command[] = [];
    const pause = () => {
      if (!input.paused) commands.push({ type: "pause" });
    };
    const R = input.rate;
    const drift = input.display - input.expected;
    const report: Decision["report"] = null;
    const seekPart =
      input.seekId !== undefined
        ? String(input.seekId)
        : (input.seekKey.split(":")[2] ?? "");
    const primeKey = `${input.epochKey}:${seekPart}`;
    const startNeed = (at: number) =>
      input.startBuffer?.(at) ?? SYNC.startBuffer;
    const needAt = (at: number) =>
      this.primed === primeKey ? SYNC.needBuffer : startNeed(at);
    const rangeFrom = (from: number, seconds: number) => ({
      from,
      to: Math.max(from, Math.min(from + seconds, input.end)),
    });

    // 1. notReady
    if (!input.hasEntryData || !input.clockValid) {
      pause();
      return {
        state: "notReady",
        commands,
        report: "buffering",
        waitRange: null,
      };
    }
    // 已回報 stuck：同一個定位世代內維持暫停，等房主 reposition 開新 epoch。
    if (this.stuckEpoch !== null) {
      if (this.stuckEpoch === input.epochKey) {
        pause();
        return {
          state: "seekTimeout",
          commands,
          report: "stuck",
          waitRange: null,
        };
      }
      this.stuckEpoch = null;
    }
    // 2. seekTimeout
    if (
      this.seekInFlight &&
      input.now - this.seekInFlight.startedAt >= SYNC.seekTimeout
    ) {
      const seek = this.seekInFlight;
      this.seekInFlight = null;
      // 舊世代的跳轉逾時不算到新世代（換了 epoch 就重新計數）。
      if (seek.epochKey !== this.failureEpoch) {
        this.failureEpoch = seek.epochKey;
        this.failures = 0;
      }
      if (seek.epochKey === input.epochKey) this.failures++;
      if (
        seek.epochKey === input.epochKey &&
        this.failures >= SYNC.seekFailuresForStuck
      ) {
        // 連續 2 次失敗：回報 stuck 並結束這次評估，等房主 reposition（不再發下一個跳轉）。
        this.failures = 0;
        this.stuckEpoch = input.epochKey;
        pause();
        return {
          state: "seekTimeout",
          commands,
          report: "stuck",
          waitRange: null,
        };
      }
    }
    // 3. seeking
    if (this.seekInFlight)
      return { state: "seeking", commands, report, waitRange: null };
    // 4a. ended
    if (input.hostEnded) {
      if (input.endReached) {
        pause();
        const last = Math.max(0, input.lastFrame);
        if (
          !this.endedSeekDone &&
          Math.abs(input.display - last) > input.frame / 2
        ) {
          this.endedSeekDone = true;
          this.startSeek(input, last, commands);
        }
      }
      return { state: "ended", commands, report, waitRange: null };
    }
    // 4. hostPaused（尚未起播或房主暫停中跳轉時，同樣套用起播門檻再跳往落點）
    if (!input.hostPlaying) {
      pause();
      const off = Math.abs(drift) > SYNC.hostPausedTolerance;
      const priming = this.primed !== primeKey;
      const pauseNeed = priming ? startNeed(input.expected) : 0;
      if ((priming || off) && !input.hasBuffer(input.expected, pauseNeed)) {
        return {
          state: "hostPaused",
          commands,
          report: priming ? "buffering" : null,
          waitRange: rangeFrom(input.expected, pauseNeed || SYNC.needBuffer),
        };
      }
      this.primed = primeKey;
      if (off) this.startSeek(input, input.expected, commands);
      return { state: "hostPaused", commands, report, waitRange: null };
    }
    // 5. waitData（起播／同 epoch 跳轉門檻 startNeed，播放中 playNeed）
    const need = needAt(input.expected);
    if (!input.hasBuffer(input.expected, need)) {
      pause();
      this.primed = null;
      return {
        state: "waitData",
        commands,
        report: report ?? "buffering",
        waitRange: rangeFrom(input.expected, need),
      };
    }
    // 6. seek（門檻同第 5 列：起播／同 epoch 跳轉 startNeed，播放中 playNeed）
    if (
      (drift <= -SYNC.lagSeek || drift >= SYNC.leadSeek) &&
      input.now - this.lastSeekAt >= SYNC.seekInterval
    ) {
      const target = Math.min(
        input.expected + this.seekLead * R,
        input.lastFrame,
      );
      const targetNeed = needAt(target);
      if (!input.hasBuffer(target, targetNeed)) {
        pause();
        this.primed = null;
        return {
          state: "waitData",
          commands,
          report: report ?? "buffering",
          waitRange: rangeFrom(target, targetNeed),
        };
      }
      this.primed = primeKey;
      this.startSeek(input, target, commands);
      return { state: "seek", commands, report, waitRange: null };
    }
    this.primed = primeKey;
    // 7. hold
    if (drift >= SYNC.holdMin && drift < SYNC.leadSeek) {
      pause();
      if (
        !this.holdWake ||
        this.holdWake.intent !== this.intent ||
        this.holdWake.at <= input.now
      ) {
        this.holdWake = {
          intent: this.intent,
          at: input.now + (drift / R) * 1000,
        };
        commands.push({ type: "wake", at: this.holdWake.at });
      }
      return { state: "hold", commands, report, waitRange: null };
    }
    // 8. play
    this.holdWake = null;
    if (input.paused) commands.push({ type: "play" });
    const target =
      Math.abs(drift) <= SYNC.deadZone
        ? R
        : R *
          (1 -
            Math.sign(drift) *
              Math.min(SYNC.rateLimit, SYNC.rateGain * Math.abs(drift)));
    if (Math.abs(target - input.playbackRate) > 1e-9)
      commands.push({ type: "rate", value: target });
    return { state: "play", commands, report, waitRange: null };
  }
}

/** C §3「對齊」：本 epoch 附加資料後呈現了 `mediaTime ≥ 入口` 的畫面，且 |drift| < 100 ms。 */
export function isAligned(
  frameMediaTime: number,
  entry: number,
  expected: number,
): boolean {
  return frameMediaTime >= entry && Math.abs(frameMediaTime - expected) < 0.1;
}
