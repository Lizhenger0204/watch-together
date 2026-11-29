/** 收看端一個 epoch 的收片器（附錄 F §2）：送 `req`／`cancel`、驗證小塊、依序附加到 MSE。 */
import { sha256Hex } from "../protocol/piece-hash";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
import type { TrackId } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import { MseSink, QuotaError } from "./mse-sink";
import { EpochReceiver, type SegInfo } from "./receiver";

export function createLinkReceiver(input: {
  position: Extract<HostMessage, { type: "position" }>;
  sink: MseSink;
  rows: readonly SegRow[];
  segments: ReadonlyMap<number, Map<TrackId, SegInfo>>;
  init: ReadonlyMap<TrackId, SegInfo>;
  initAppended: boolean;
  onInit(track: TrackId): void;
  isCurrent(): boolean;
  nextReqId(): number;
  send(message: ViewerMessage): void;
  trimBefore(): number;
  quota(): void;
}) {
  const { position, sink } = input;
  const { config, epoch, entry, until } = position;
  return new EpochReceiver(
    epoch,
    entry,
    until,
    sink.tracks,
    input.rows,
    input.segments,
    input.init,
    input.initAppended,
    {
      now: () => performance.now(),
      sendReq: ({ reqId, index, track, pieces }) =>
        input.send({ type: "req", config, epoch, reqId, index, track, pieces }),
      sendCancel: (reqId) => input.send({ type: "cancel", reqId }),
      verify: async (data, hash) => (await sha256Hex(data)) === hash,
      append: async (track, index, bytes) => {
        try {
          await sink.appendPiece(
            track,
            index,
            bytes,
            input.trimBefore,
            input.isCurrent,
          );
        } catch (error) {
          if (error instanceof QuotaError && input.isCurrent()) input.quota();
          throw error;
        }
        if (index === null && input.isCurrent()) input.onInit(track);
      },
    },
    input.nextReqId,
  );
}
