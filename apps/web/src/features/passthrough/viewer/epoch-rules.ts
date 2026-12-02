/** 收看端何時開新 epoch（ADR 0007 附錄 F §2）。 */
import { ptLog } from "../protocol/debug";
import { segmentAt, type SegRow } from "../segment/segtable";
import type { MseSink } from "./mse-sink";
import type { EpochReceiver } from "./receiver";
import type { SyncResult } from "./sync-driver";

/**
 * 狀態機要的位置落在本 epoch 已附加與已請求的範圍之外（往回跳到已清掉的位置，或往前跳得比
 * 下一個待附加段遠 3 秒以上）時要開新 epoch，由房主重選入口。
 */
export function outsideEpoch(
  rows: readonly SegRow[],
  receiver: Pick<EpochReceiver, "entry" | "nextToAppend">,
  sink: Pick<MseSink, "covers" | "tracks">,
  {
    waitRange,
    aligned,
    seekChanged,
  }: Pick<SyncResult, "waitRange" | "aligned"> & { seekChanged: boolean },
): boolean {
  // 定位中房主可能選了未來的入口。原播放意圖下要等房主走到入口。
  if (!waitRange || (!aligned && !seekChanged)) return false;
  const rowIndexAt = (time: number) => {
    const found = segmentAt(rows, time);
    if (found >= 0) return found;
    return time < (rows[0]?.[0] ?? 0) ? 0 : rows.length - 1;
  };
  let next = Infinity;
  for (const t of sink.tracks) next = Math.min(next, receiver.nextToAppend[t]);
  if (sink.covers(waitRange.from, waitRange.from + 0.05)) {
    // 落點雖在緩衝內，但若整個 waitRange 未齊且缺口皆在 nextToAppend 之前（不會再請求），仍開新 epoch。
    if (
      waitRange.to > waitRange.from + 0.05 &&
      !sink.covers(waitRange.from, waitRange.to)
    )
      return rowIndexAt(Math.max(waitRange.from, waitRange.to - 0.001)) < next;
    return false;
  }
  const index = rowIndexAt(waitRange.from);
  const behind = index < next || index < receiver.entry;
  const ahead =
    index > next && (rows[index]?.[0] ?? 0) - (rows[next]?.[0] ?? 0) > 3;
  return behind || ahead;
}

/** 這個 epoch 的有效入口時間：音訊起點晚於第一張畫面時，以共同區間起點為準（附錄 B §3）。 */
export function effectiveEntryTime(
  rows: readonly SegRow[],
  entry: number,
  configStart?: number,
): number {
  return Math.max(rows[entry]?.[0] ?? 0, configStart ?? 0);
}

/** 入口資料到齊後在這個 epoch 內一直有效（之後清已播緩衝會裁掉入口段）。 */
export function entryReady(
  latch: { epoch: number },
  receiver: EpochReceiver | null,
  sink: MseSink,
  entryTime: number,
): boolean {
  if (!receiver) return false;
  if (latch.epoch === receiver.epoch) return true;
  if (receiver.appendedBytes > 0 && sink.covers(entryTime, entryTime + 0.05)) {
    latch.epoch = receiver.epoch;
    return true;
  }
  return false;
}

/** 診斷紀錄（只在 __PT_DEBUG__ 時輸出）：狀態機狀態改變或每 2 秒一次。回傳新的鍵。 */
export function logSync(
  last: string,
  result: SyncResult,
  epoch: number,
  now: number,
  info: {
    t: number;
    receiver: EpochReceiver | null;
    sink: MseSink;
    entryTime: number;
  },
): string {
  const key = `${result.state}:${epoch}:${result.waitRange ? result.waitRange.from.toFixed(1) : "-"}:${Math.floor(now / 2000)}`;
  if (key === last) return last;
  ptLog(
    "viewer sync",
    key,
    "t",
    info.t.toFixed(2),
    "E",
    result.expected?.toFixed(2),
    "app",
    info.receiver?.appendedBytes,
    "buf",
    JSON.stringify(info.sink.buffered(0)),
    JSON.stringify(info.sink.buffered(1)),
    "entry",
    info.entryTime,
  );
  return key;
}
