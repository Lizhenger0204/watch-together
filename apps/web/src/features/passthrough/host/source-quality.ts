import {
  QUALITY_LEVELS,
  transcodeQualityLevel,
  type EncodingTarget,
  type QualityLevel,
} from "@project/shared";
import type { PeerSource } from "./peer-session-types";
import type { SourceModel } from "./source-model";

/**
 * 房間畫質（passthrough-transcode.md「選層」）：解析度、FPS 上限與畫質等級。
 * `maxBitrate` 是畫質等級在實際送出高度換算出的參考位元率（第三層上限），也用來判斷原片的位元率是否高於房間畫質。
 */
export type RoomTarget = Pick<EncodingTarget, "targetHeight" | "maxBitrate"> & {
  maxFramerate?: EncodingTarget["maxFramerate"];
  level: QualityLevel;
  /** 「原片直送」開關（T-152）：false 時不送原片，畫質等級「原片」改以超高畫質轉碼。 */
  allowOriginal: boolean;
};

export function sameRoomTarget(a: RoomTarget, b: RoomTarget): boolean {
  return (
    a.targetHeight === b.targetHeight &&
    a.maxBitrate === b.maxBitrate &&
    (a.maxFramerate ?? null) === (b.maxFramerate ?? null) &&
    a.level === b.level &&
    a.allowOriginal === b.allowOriginal
  );
}

/** 實際允許送出的最高等級：關閉原片直送時「原片」降為超高畫質（轉碼）。 */
export function effectiveLevel(target: RoomTarget): QualityLevel {
  return target.allowOriginal
    ? target.level
    : transcodeQualityLevel(target.level);
}

export function frameRateLimit(model: SourceModel, target: RoomTarget) {
  const fps = target.maxFramerate;
  return fps != null && model.video.frameRate > fps ? fps : null;
}

/** 某個送出版本的畫質：原片的等級是 `"source"`，第二層是轉碼等級；`bitrate` 是平均位元率。 */
type DeliveredQuality = {
  height: number;
  frameRate: number;
  level: QualityLevel;
  bitrate: number;
};

export function sourceQuality(
  model: SourceModel,
  delivery?: Pick<PeerSource, "videoHeight" | "videoLevel" | "videoBitrate">,
): DeliveredQuality {
  const entry = model.video.entry;
  return {
    height:
      delivery?.videoHeight ?? (entry.kind === "video" ? entry.height : 0),
    frameRate: model.video.frameRate,
    level: delivery?.videoLevel ?? "source",
    bitrate: delivery?.videoBitrate ?? model.bitrate,
  };
}

const levelRank = (level: QualityLevel) => QUALITY_LEVELS.indexOf(level);

/**
 * 送出的版本是否超過房間畫質（BUG-012：解析度、FPS 或畫質任一項較高）。
 * 原片：不允許送原片（開關關閉）就算超過；房間等級不是「原片」時，平均位元率高於房間參考位元率才算超過
 * （T-152「開關開啟時維持現行行為」：原片不比房間畫質高就照送）。轉碼版本比畫質等級。
 */
export function exceedsTarget(quality: DeliveredQuality, target: RoomTarget) {
  if (target.targetHeight !== null && target.targetHeight < quality.height)
    return true;
  if (target.maxFramerate != null && target.maxFramerate < quality.frameRate)
    return true;
  if (quality.level === "source")
    return (
      !target.allowOriginal ||
      (target.level !== "source" && target.maxBitrate < quality.bitrate)
    );
  return levelRank(effectiveLevel(target)) < levelRank(quality.level);
}

/** 房間畫質低於原片（或不允許送原片）：絕不送原片，全房先試第二層。 */
export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  return exceedsTarget(sourceQuality(model), target);
}
