/**
 * 收看端每個 loop 的收片步驟（附錄 F §2「超前限制」、C §4）：依同步結果決定急件範圍與預讀，
 * 檢查逾時、片尾 `endOfStream`，開播後裁掉已播超過 10 秒的緩衝。
 */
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
  receiver.checkTimeouts();
  const E = result.expected ?? entryTime;
  const started = result.aligned;
  const L = started ? Math.min(E, result.display + 3) : Math.max(entryTime, E);
  // 狀態機等待的範圍（waitData／跳轉落點）；定位中（尚未對齊）是 [entry, until)。
  const urgent =
    input.wait.urgent(end, receiver.nextUnappendedTime) ??
    (started
      ? (result.waitRange ?? { from: E, to: E + 0.5 })
      : { from: entryTime, to: Math.max(receiver.until, entryTime + 0.5) });
  receiver.plan({
    aheadBytes: Math.round(sink.aheadSeconds(E) * (bitrate / 8)),
    lead: {
      from: L,
      seconds: leadSeconds(leadBytes, bitrate),
      bytes: leadBytes,
    },
    urgent,
  });
  if (started) void sink.trim(Math.min(input.currentTime, E) - 10);
}
