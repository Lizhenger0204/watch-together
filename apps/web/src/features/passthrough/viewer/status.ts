/** 收看端 `status`（附錄 B §4、F §4）：每 250 ms 一則，可替換。 */
import type { ViewerMessage } from "../protocol/messages";
import type { MseSink } from "./mse-sink";
import type { EpochReceiver } from "./receiver";
import type { SyncResult } from "./sync-driver";

export function buildStatus(input: {
  config: number;
  receiver: EpochReceiver;
  sink: MseSink;
  result: SyncResult;
  armed: boolean;
  seekId: number;
  readyWaitId: number | null;
}): Extract<ViewerMessage, { type: "status" }> {
  const { receiver, sink, result } = input;
  const state = !input.armed
    ? "awaitingClick"
    : result.report === "stuck"
      ? "stuck"
      : result.report === "buffering"
        ? "buffering"
        : result.playing
          ? "playing"
          : "paused";
  return {
    type: "status",
    config: input.config,
    epoch: receiver.epoch,
    presentedTime: result.display,
    aligned: result.aligned,
    reservedBytes: receiver.reservedBytes,
    receivedBytes: receiver.receivedBytes,
    appendedBytes: receiver.appendedBytes,
    aheadBytes: 0,
    aheadSeconds:
      result.expected === null ? 0 : sink.aheadSeconds(result.expected),
    buffered: {
      video: sink.buffered(0).slice(0, 4),
      audio: sink.buffered(1).slice(0, 4),
    },
    state,
    driftMs: result.driftMs,
    seekId: input.seekId,
    lagMs: result.lagMs,
    readyWaitId: input.readyWaitId,
    nextIndex: {
      video: receiver.nextToAppend[0],
      ...(sink.tracks.length > 1 ? { audio: receiver.nextToAppend[1] } : {}),
    },
  };
}
