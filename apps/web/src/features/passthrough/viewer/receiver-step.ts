/**
 * 收看端每個 loop 的收片步驟（附錄 F §2「超前限制」、C §4）：依同步結果決定急件範圍與預讀，
 * 檢查逾時、片尾 `endOfStream`，開播後裁掉已播超過 10 秒的緩衝。
 */
import {
  fitsMinimumStartBuffer,
  PACE,
  startBufferSeconds,
} from "../budget/pace";
import { segmentAt, type SegRow } from "../segment/segtable";
import { leadSeconds } from "../protocol/constants";
import type { MseSink } from "./mse-sink";
import type { EpochReceiver } from "./receiver";
import type { SyncResult } from "./sync-driver";
import type { WaitDriver } from "./wait-driver";

export function stepReceiver(input: {
  receiver: EpochReceiver;
  sink: MseSink;
  result: SyncResult;
  entryTime: number;
  end: number;
  bitrate: number;
  leadBytes: number;
  wait: WaitDriver;
  currentTime: number;
}) {
  const { receiver, sink, result, entryTime, end, bitrate, leadBytes } = input;
  if (receiver.reachedEnd) void sink.endOfStream();
  const E = result.expected ?? entryTime;
  const started = result.aligned;
  if (started) void sink.trim(Math.min(input.currentTime, E) - 10);
  const ahead = sink.aheadSeconds(E);
  const high = leadSeconds(leadBytes, bitrate);
  // 已到水位的在途請求會等房主恢復配速，不把有意暫停判成逾時。
  if (ahead >= high && !result.waitRange) return;
  receiver.checkTimeouts();
  // 同 epoch 內房主跳轉尚未對齊新落點時，L 不受跳轉前舊 display + 3 卡住。
  const L =
    started && result.seekAligned
      ? Math.min(E, result.display + 3)
      : Math.max(entryTime, E);
  // 狀態機等待的範圍（waitData／跳轉落點）；定位中（尚未對齊）涵蓋 [entry, until) 與狀態機起播範圍。
  const urgent =
    input.wait.urgent(end, receiver.nextUnappendedTime) ??
    (started
      ? (result.waitRange ?? { from: E, to: E + 0.5 })
      : {
          from: entryTime,
          to: Math.max(
            receiver.until,
            result.waitRange?.to ?? 0,
            entryTime + 0.5,
          ),
        });
  receiver.plan({
    aheadBytes: Math.round(ahead * (bitrate / 8)),
    lead: {
      from: L,
      seconds: high,
      bytes: leadBytes,
    },
    urgent,
  });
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
      return (
        waiting.to - waiting.from + 1e-6 >=
          Math.min(PACE.minStartS, remaining) &&
        !fitsMinimumStartBuffer(local(waiting.from), leadBytes, remaining)
      );
    },
  };
}
