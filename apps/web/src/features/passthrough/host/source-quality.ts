import type { EncodingTarget } from "@project/shared";
import type { SourceModel } from "./source-model";

export type RoomTarget = Pick<EncodingTarget, "targetHeight" | "maxBitrate">;

export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  const entry = model.video.entry;
  return (
    (entry.kind === "video" &&
      target.targetHeight !== null &&
      target.targetHeight < entry.height) ||
    target.maxBitrate < model.bitrate * 0.9
  );
}
