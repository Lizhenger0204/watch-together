import type { EncodingTarget } from "@project/shared";
import type { SourceModel } from "./source-model";

export type RoomTarget = Pick<EncodingTarget, "targetHeight" | "maxBitrate"> & {
  /** 房間位元率檔位選「原片」時為 true，避免被 SOURCE_BITRATE_MAX 上限誤判為低於片源。 */
  sourceBitrate?: boolean;
};

export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  const entry = model.video.entry;
  return (
    (entry.kind === "video" &&
      target.targetHeight !== null &&
      target.targetHeight < entry.height) ||
    (!target.sourceBitrate && target.maxBitrate < model.bitrate * 0.9)
  );
}
