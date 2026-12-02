import type { EncodingTarget } from "@project/shared";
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
  return fps != null && model.video.frameSeconds < 1 / fps ? fps : null;
}

export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  const entry = model.video.entry;
  return (
    (entry.kind === "video" &&
      target.targetHeight !== null &&
      target.targetHeight < entry.height) ||
    frameRateLimit(model, target) !== null ||
    (!target.sourceBitrate && target.maxBitrate < model.bitrate * 0.9)
  );
}
