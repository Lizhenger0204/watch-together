/** P2P 轉碼的協定常數（ADR 0007 附錄 B、C §6、F；passthrough.md §5）。 */
export const PASSTHROUGH_VERSION = 3;

export const KiB = 1024;
export const MiB = 1024 * KiB;

/** 小塊大小（附錄 F §3）。 */
export const PIECE_BYTES = 256 * KiB;
/** 每份片段封裝後上限（附錄 F §3：≤ 4 MiB，最多 16 塊）。 */
export const MAX_SEGMENT_BYTES = 4 * MiB;
/** 超前空間加上 F §2 的急件例外（封裝後位元組）。 */
export const urgentCapacity = (leadBytes: number, initBytes = 0) =>
  leadBytes + MAX_SEGMENT_BYTES + initBytes;

export const MAX_PIECES = MAX_SEGMENT_BYTES / PIECE_BYTES;
/** INIT 每軌上限（附錄 F §2；超過就停用第二層）。 */
export const MAX_INIT_BYTES = 1 * MiB;
/** 影像片段時間上限（秒）。 */
export const MAX_VIDEO_SEGMENT_SECONDS = 2;
/** 每則訊息上限（`chunk` 的上界）。 */
export const MAX_CHUNK_BYTES = 64 * KiB;
/** 分框標頭（附錄 F §3）。 */
export const FRAME_HEADER_BYTES = 20;
/** init 的時段序號。 */
export const INIT_INDEX = 0xffffffff;
/** 收看端「已預留＋已收到未附加」上限（附錄 F §2）。 */
export const RECEIVE_LIMIT_BYTES = 16 * MiB;
/** 每個來源最多在途請求數（附錄 F §2）。 */
export const MAX_REQUESTS_PER_SOURCE = 2;
/** 超前量（附錄 C §4）。 */
export const LEAD_BYTES_DEFAULT = 80 * MiB;
export const LEAD_BYTES_MIN = 16 * MiB;
export const LEAD_SECONDS_MAX = 20;
/** 控制頻道單則與背壓上限（附錄 B §4）。 */
export const CONTROL_MESSAGE_MAX_BYTES = 16 * KiB;
export const CONTROL_BUFFERED_MAX_BYTES = 16 * KiB;

/** 兩端各自宣告的 `chunk`，送方用兩者較小值（附錄 F §3）。 */
export function localChunkLimit(sctpMaxMessageSize: number | null): number {
  if (sctpMaxMessageSize === null || !(sctpMaxMessageSize > 0))
    return MAX_CHUNK_BYTES;
  return Math.min(MAX_CHUNK_BYTES, Math.floor(sctpMaxMessageSize));
}

export function negotiatedChunk(local: number, remote: number): number {
  return Math.min(local, remote, MAX_CHUNK_BYTES);
}

/** 片段第 `piece` 塊的大小；超出範圍回 0。 */
export function pieceSize(segmentBytes: number, piece: number): number {
  const start = piece * PIECE_BYTES;
  if (piece < 0 || start >= segmentBytes) return 0;
  return Math.min(PIECE_BYTES, segmentBytes - start);
}

export function pieceCount(segmentBytes: number): number {
  return Math.ceil(segmentBytes / PIECE_BYTES);
}

/** `LEAD_S = min(20, LEAD_BYTES × 8 / b)`（附錄 C §4）。 */
export function leadSeconds(leadBytes: number, bitrateBps: number): number {
  if (!(bitrateBps > 0)) return LEAD_SECONDS_MAX;
  return Math.min(LEAD_SECONDS_MAX, (leadBytes * 8) / bitrateBps);
}
