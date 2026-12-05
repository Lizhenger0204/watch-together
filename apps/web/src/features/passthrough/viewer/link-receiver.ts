import type { RtcDataChannel } from "../../transport";
import { localChunkLimit } from "../protocol/constants";
import { sha256Hex } from "../protocol/piece-hash";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
import type { TrackId } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import type { ViewerSwarm } from "../swarm/viewer";
import { MseSink, QuotaError } from "./mse-sink";
import { EpochReceiver, type SegInfo } from "./receiver";
import type { ReceiverDrains } from "./receiver-drains";

export function sendAudit(
  channels: Iterable<RtcDataChannel>,
  frames: Iterable<Uint8Array<ArrayBuffer>>,
) {
  const channel = [...channels].reverse().find((c) => c.readyState === "open");
  if (!channel) return false;
  for (const frame of frames) channel.send(frame);
  return true;
}

/** 把這條 `pt-ctl` 的狀態交給散布（T-147）；回傳解除函式。 */
export function bindSwarm(
  swarm: ViewerSwarm | undefined,
  s: {
    send(message: ViewerMessage): void;
    receiver(): EpochReceiver | null;
    drains: ReceiverDrains;
    /** 房主時鐘 − 本機時鐘（毫秒）。 */
    offset(): number;
    rows(): readonly SegRow[];
    segments(): ReadonlyMap<number, Map<TrackId, SegInfo>>;
    maxMessageSize: number | null;
    chunk(): number;
    channels(): Iterable<RtcDataChannel>;
    piece(...args: Parameters<EpochReceiver["piece"]>): void;
  },
) {
  return swarm?.attach({
    send: s.send,
    receiver: s.receiver,
    drains: s.drains,
    hostClock: () => performance.timeOrigin + performance.now() + s.offset(),
    offset: s.offset,
    rows: s.rows,
    segments: s.segments,
    hostChunk: () => Math.min(localChunkLimit(s.maxMessageSize), s.chunk()),
    audit: (frames) => sendAudit(s.channels(), frames),
    piece: s.piece,
  });
}

export function createLinkReceiver(input: {
  position: Extract<HostMessage, { type: "position" }>;
  mediaBps?: number;
  drains: ReceiverDrains;
  closeHostData?(): void;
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
  swarm?: ViewerSwarm;
}) {
  const { position, sink, swarm } = input;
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
      mediaBps: input.mediaBps,
      drains: input.drains,
      willDrain: () => !!swarm?.getView().enabled,
      closeData: (from) => {
        if (from === "host") input.closeHostData?.();
        else swarm?.closeData(from);
      },
      sendReq: (r) => {
        if (!swarm?.request(config, epoch, r)) {
          const { reqId, index, track, pieces } = r;
          input.send({
            type: "req",
            config,
            epoch,
            reqId,
            index,
            track,
            pieces,
          });
        }
      },
      sendCancel: (reqId, source, drain) => {
        if (!swarm?.cancel(reqId, source, drain))
          input.send({
            type: "cancel",
            reqId,
            ...(drain ? { drain: true } : {}),
          });
      },
      routes: swarm?.routes,
      sourceCount: swarm?.sources,
      replaceSource: swarm?.replace,
      verified: swarm?.retain,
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
