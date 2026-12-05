/**
 * 房主單一連線的雙水位配速與 `quota` 水位追蹤（附錄 C §4、F §2）。
 * 從 `peer-session.ts` 拆出以維持檔案大小上限與單一職責。
 */
import { paceMode, type PaceMode } from "../budget/pace";
import { LEAD_BYTES_DEFAULT, urgentCapacity } from "../protocol/constants";
import type { StatusMessage } from "../protocol/messages";
import { overlaps } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import { halveLeadBytes } from "./peer-session-rules";

export class PeerPace {
  private _mode: PaceMode = "fill";
  private _leadBytes = LEAD_BYTES_DEFAULT;
  private config: number | undefined;
  private quotas = 0;
  private need: StatusMessage["need"];

  get mode(): PaceMode {
    return this._mode;
  }

  get catchingUp(): boolean {
    return this._mode === "fill";
  }

  get leadBytes(): number {
    return this._leadBytes;
  }

  /** 換 config（換片或改層）：`quota` 計數與 `LEAD_BYTES` 兩端統一重設為 80 MiB。 */
  configure(config: number) {
    if (config === this.config) return;
    this.config = config;
    this.quotas = 0;
    this.need = undefined;
    this._leadBytes = LEAD_BYTES_DEFAULT;
  }

  /** 新 epoch 從 0 秒超前起算：回到快速補；回傳是否由非快速補切回快速補。 */
  enterNewEpoch(): boolean {
    const refill = this._mode !== "fill";
    this._mode = "fill";
    this.need = undefined;
    return refill;
  }

  /** 依收看端最新 `status.aheadSeconds` 更新雙水位模式。 */
  update(
    status: StatusMessage,
    bitrateBps: number,
  ): { changed: boolean; refill: boolean; mode: PaceMode } {
    const { need, aheadBytes, reservedBytes, receivedBytes, appendedBytes } =
      status;
    const committed =
      aheadBytes + reservedBytes + receivedBytes - appendedBytes;
    this.need =
      need && committed <= urgentCapacity(this._leadBytes, need.initBytes)
        ? need
        : undefined;
    const next = paceMode(status.aheadSeconds, bitrateBps, this._leadBytes);
    if (next === this._mode)
      return { changed: false, refill: false, mode: next };
    const refill = next === "fill" || this._mode === "fill";
    this._mode = next;
    return { changed: true, refill, mode: next };
  }

  permits(index: number | null, rows: readonly SegRow[]): boolean {
    return (
      this._mode !== "pause" ||
      (!!this.need && (index === null || overlaps(rows[index], this.need)))
    );
  }

  /**
   * 處理收看端 `quota` 訊息：核對當前 `config` 與 `epoch`，忽略過期訊息；
   * 合法時把 `LEAD_BYTES` 減半（下限 16 MiB），同一 config 第 3 次回傳 `"demote"`。
   */
  onQuota(
    msg: { config: number; epoch: number },
    currentConfig: number | undefined,
    currentEpoch: number,
  ): "ignore" | "ok" | "demote" {
    if (
      currentConfig === undefined ||
      currentEpoch < 0 ||
      msg.config !== currentConfig ||
      msg.epoch !== currentEpoch
    )
      return "ignore";
    this._leadBytes = halveLeadBytes(this._leadBytes);
    if (++this.quotas >= 3) return "demote";
    return "ok";
  }
}
