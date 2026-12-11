import {
  QUALITY_LEVELS,
  type EncodingTarget,
  type QualityLevel,
} from "@project/shared";
import type { PeerSource } from "./peer-session-types";
import type { SourceModel } from "./source-model";

export type RoomTarget = Pick<EncodingTarget, "targetHeight" | "maxBitrate"> & {
  maxFramerate?: EncodingTarget["maxFramerate"];
  level: QualityLevel;
};

export function sameRoomTarget(a: RoomTarget, b: RoomTarget): boolean {
  return (
    a.targetHeight === b.targetHeight &&
    a.maxBitrate === b.maxBitrate &&
    (a.maxFramerate ?? null) === (b.maxFramerate ?? null) &&
    a.level === b.level
  );
}

export function frameRateLimit(model: SourceModel, target: RoomTarget) {
  const fps = target.maxFramerate;
  return target.level !== "source" && fps != null && model.video.frameRate > fps
    ? fps
    : null;
}

export function sourceQuality(
  model: SourceModel,
  delivery?: Pick<PeerSource, "videoHeight" | "videoLevel" | "sourceVideoCap">,
) {
  const entry = model.video.entry;
  return {
    height:
      delivery?.videoHeight ?? (entry.kind === "video" ? entry.height : 0),
    frameRate: model.video.frameRate,
    level: delivery?.videoLevel ?? "ultra",
    sourceVideoCap: delivery?.sourceVideoCap,
  };
}

/** BUG-012：已排入頻道的版本須符合最新房間設定。 */
export function exceedsTarget(
  quality: ReturnType<typeof sourceQuality>,
  target: RoomTarget,
  sourceVideoCap?: number,
) {
  if (target.level === "source")
    return (
      quality.sourceVideoCap === undefined ||
      (sourceVideoCap !== undefined && quality.sourceVideoCap > sourceVideoCap)
    );
  return (
    (target.targetHeight !== null && target.targetHeight < quality.height) ||
    (target.maxFramerate != null && target.maxFramerate < quality.frameRate) ||
    QUALITY_LEVELS.indexOf(target.level) < QUALITY_LEVELS.indexOf(quality.level)
  );
}
