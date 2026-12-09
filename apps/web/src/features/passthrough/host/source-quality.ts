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
 * `maxBitrate` 是第三層換算出的上限，只給預算與第三層參考，不參與「是否低於原片」的判斷。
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

/** 某個送出版本的畫質：原片的等級是 `"source"`，第二層是轉碼等級。 */
type DeliveredQuality = {
  height: number;
  frameRate: number;
  level: QualityLevel;
};

export function sourceQuality(
  model: SourceModel,
  delivery?: Pick<PeerSource, "videoHeight" | "videoLevel">,
): DeliveredQuality {
  const entry = model.video.entry;
  return {
    height:
      delivery?.videoHeight ?? (entry.kind === "video" ? entry.height : 0),
    frameRate: model.video.frameRate,
    level: delivery?.videoLevel ?? "source",
  };
}

const levelRank = (level: QualityLevel) => QUALITY_LEVELS.indexOf(level);

/**
 * 送出的版本是否超過房間畫質（BUG-012：解析度、FPS 或畫質等級任一項較高）。原片算最高一級「原片」：
 * 只有開關開啟且房間等級是「原片」才合規（使用者 2026-12-09 決定）；開關關閉時房間的「原片」算「超高畫質」。
 */
export function exceedsTarget(quality: DeliveredQuality, target: RoomTarget) {
  return (
    (target.targetHeight !== null && target.targetHeight < quality.height) ||
    (target.maxFramerate != null && target.maxFramerate < quality.frameRate) ||
    levelRank(effectiveLevel(target)) < levelRank(quality.level)
  );
}

/**
 * 這個片源（高度與 FPS）在房間畫質下可以送原片（passthrough-transcode.md §1）：選層與開播前的上傳預估
 * （room-state.ts `perViewerUploadEstimate`）共用這一個判斷。
 */
export function originalAllowed(
  video: { height: number; frameRate: number },
  target: RoomTarget,
): boolean {
  return !exceedsTarget({ ...video, level: "source" }, target);
}

/** 房間畫質低於原片（或不允許送原片）：絕不送原片，全房先試第二層。 */
export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  return !originalAllowed(sourceQuality(model), target);
}
