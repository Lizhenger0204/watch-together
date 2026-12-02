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

export function belowSource(
  model: SourceModel,
  target: RoomTarget,
  delivery?: Pick<PeerSource, "videoHeight" | "videoBitrate">,
): boolean {
  const entry = model.video.entry;
  const height =
    delivery?.videoHeight ?? (entry.kind === "video" ? entry.height : 0);
  const bitrate = delivery?.videoBitrate ?? model.bitrate;
  return (
    (target.targetHeight !== null && target.targetHeight < height) ||
    frameRateLimit(model, target) !== null ||
    (!target.sourceBitrate && target.maxBitrate < bitrate)
  );
}
