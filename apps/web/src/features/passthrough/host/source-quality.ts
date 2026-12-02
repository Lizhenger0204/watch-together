import type { EncodingTarget } from "@project/shared";
import type { PeerSource } from "./peer-session-types";
import type { SourceModel } from "./source-model";

export type RoomTarget = Pick<EncodingTarget, "targetHeight" | "maxBitrate"> & {
  maxFramerate?: EncodingTarget["maxFramerate"];
  /** 房間位元率檔位選「原片」時為 true，避免被 SOURCE_BITRATE_MAX 上限誤判為低於片源。 */
  sourceBitrate?: boolean;
};

export function sameRoomTarget(a: RoomTarget, b: RoomTarget): boolean {
  return (
    a.targetHeight === b.targetHeight &&
    a.maxBitrate === b.maxBitrate &&
    (a.maxFramerate ?? null) === (b.maxFramerate ?? null) &&
    Boolean(a.sourceBitrate) === Boolean(b.sourceBitrate)
  );
}

export function frameRateLimit(model: SourceModel, target: RoomTarget) {
  const fps = target.maxFramerate;
  return fps != null && model.video.frameRate > fps ? fps : null;
}

type DeliveredQuality = { height: number; bitrate: number; frameRate: number };

export function sourceQuality(
  model: SourceModel,
  delivery?: Pick<PeerSource, "videoHeight" | "videoBitrate">,
): DeliveredQuality {
  const entry = model.video.entry;
  return {
    height:
      delivery?.videoHeight ?? (entry.kind === "video" ? entry.height : 0),
    bitrate: delivery?.videoBitrate ?? model.bitrate,
    frameRate: model.video.frameRate,
  };
}

export function exceedsTarget(quality: DeliveredQuality, target: RoomTarget) {
  return (
    (target.targetHeight !== null && target.targetHeight < quality.height) ||
    (target.maxFramerate != null && target.maxFramerate < quality.frameRate) ||
    (!target.sourceBitrate && target.maxBitrate < quality.bitrate)
  );
}

export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  return exceedsTarget(sourceQuality(model), target);
}
