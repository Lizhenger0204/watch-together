/**
 * 收看端每個 loop 的收片步驟（附錄 F §2「超前限制」、C §4）：依同步結果決定急件範圍與預讀，
 * 檢查逾時、片尾 `endOfStream`，開播後裁掉已播超過 10 秒的緩衝。
 */
import { PACE, startBufferSeconds } from "../budget/pace";
import { segmentAt, type SegRow } from "../segment/segtable";
import { leadSeconds, urgentCapacity } from "../protocol/constants";
import type { MseSink } from "./mse-sink";
import type { EpochReceiver } from "./receiver";
import type { SyncResult } from "./sync-driver";
import type { WaitDriver } from "./wait-driver";

export function stepReceiver(input: {
  receiver: EpochReceiver;
  sink: Pick<MseSink, "endOfStream" | "trim" | "aheadSeconds" | "buffered">;
  result: SyncResult;
  entryTime: number;
  end: number;
  bitrate: number;
  leadBytes: number;
  wait: Pick<WaitDriver, "urgent">;
  currentTime: number;
}) {
  const { receiver, sink, result, entryTime, end, bitrate, leadBytes } = input;
  if (receiver.reachedEnd) void sink.endOfStream();
  const E = result.expected ?? entryTime;
  const started = result.aligned;
  if (started) void sink.trim(Math.min(input.currentTime, E) - 10);
  const ahead = result.expected === null ? 0 : sink.aheadSeconds(E);
  const high = leadSeconds(leadBytes, bitrate);
  // 同 epoch 內房主跳轉尚未對齊新落點時，L 不受跳轉前舊 display + 3 卡住。
  const L =
    started && result.seekAligned
      ? Math.min(E, result.display + 3)
      : Math.max(entryTime, E);
  // 狀態機等待的範圍（waitData／跳轉落點）；定位中（尚未對齊）涵蓋 [entry, until) 與狀態機起播範圍。
  const roomWait = input.wait.urgent(end, receiver.nextUnappendedTime);
  const urgent =
    roomWait ??
    (started
      ? (result.waitRange ?? { from: E, to: E + 0.5 })
      : {
          from: entryTime,
          to: Math.min(
            end,
            Math.max(
              receiver.until,
              result.waitRange?.to ?? 0,
              entryTime + 0.5,
            ),
          ),
        });
  const needed = roomWait ?? (result.waitRange && urgent);
  receiver.plan({
    aheadBytes: receiver.aheadBytes(E, (track) => sink.buffered(track)),
    aheadSeconds: ahead,
    needed,
    lead: {
      from: L,
      seconds: high,
      bytes: leadBytes,
    },
    urgent,
  });
  // 觸頂停送期間的預讀不計逾時。
  if (ahead < high || needed) receiver.checkTimeouts();
}

export function viewerStartBuffer(
  rows: readonly SegRow[],
  receiver: EpochReceiver | null,
  bitrate: number,
  leadBytes: number,
  end: number,
) {
  const local = (at: number) =>
    receiver?.localBitrate(segmentAt(rows, at), bitrate) ?? bitrate;
  return {
    seconds: (at: number) => startBufferSeconds(local(at), leadBytes),
    blocked: (waiting: SyncResult["waitRange"]) => {
      if (!waiting) return false;
      const remaining = end - waiting.from;
      const seconds = Math.min(PACE.minStartS, remaining);
      if (seconds <= 0 || waiting.to - waiting.from + 1e-6 < seconds)
        return false;
      const bytes = receiver?.requiredBytes({
        from: waiting.from,
        to: waiting.from + seconds,
      });
      return bytes !== undefined && bytes > urgentCapacity(leadBytes);
    },
  };
}
