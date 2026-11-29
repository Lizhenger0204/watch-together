/**
 * 時間軸的輸入與輸出（ADR 0007 附錄 B §3）。時間一律用該軌 timescale 的整數 tick，
 * 只有對外的區間（`start`、`end`）換成秒。
 */

/** 拆檔器給的一個 sample（解碼順序）。 */
export interface SourceSample {
  /** 來源 DTS（MP4 由 `stts` 累加；MKV 沒有，留 null 由 `deriveMkvDts` 推導）。 */
  dts: number | null;
  /** 來源 CTS（MP4）或區塊時間（MKV），即套用 edit 前的 PTS。 */
  cts: number;
  /** 解碼時長；MKV 區塊沒寫時為 null。 */
  duration: number | null;
  size: number;
  /** 容器標的同步樣本（MP4 `stss`、MKV keyframe）。 */
  key: boolean;
}

/** 套用時間軸後的 sample（輸出時間軸，tick）。 */
export interface TimedSample {
  dts: number;
  pts: number;
  duration: number;
  size: number;
  key: boolean;
}

export type TimelineResult<T> =
  ({ ok: true } & T) | { ok: false; reason: string };

/** MP4 `elst` 的一段（`segmentDuration` 用 movie timescale，`mediaTime` 用 track timescale，-1 = 空白段）。 */
export interface EditEntry {
  segmentDuration: number;
  mediaTime: number;
  mediaRate: number;
}
