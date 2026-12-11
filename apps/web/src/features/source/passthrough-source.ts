/**
 * P2P 轉碼的拆檔來源（ADR 0007 附錄 B §5「T-138」、streaming.md §1）。
 *
 * 偵測為「標頭 Main 10、實際 8-bit」時，**不論房主本機是否能直接播**，拆檔器都讀
 * 修正後的零複製 Blob；修補不可用時照常送原檔（收看端解碼失敗會回 `fail` 並降層）。
 */
import {
  buildZeroCopyHevcProfileFix,
  inspectHevcProfile,
  type HevcContainerInspection,
} from "./hevc-header";

export interface PassthroughSource {
  /** 拆檔器要讀的 Blob：修補成功時是零複製修正版，否則是原檔。 */
  blob: Blob;
  /** 偵測到「標頭 Main 10、實際 8-bit」。 */
  mismatchMain10On8Bit: boolean;
  /** `blob` 是修正版。 */
  headerFixed: boolean;
  /** 偵測到矛盾但修補不可用的原因（T-138 的降級條件）；其他情況為 null。 */
  fixUnavailableReason: string | null;
}

export async function resolvePassthroughSource(
  file: Blob,
  inspect: (
    file: Blob,
  ) => Promise<HevcContainerInspection | null> = inspectHevcProfile,
): Promise<PassthroughSource> {
  const inspection = await inspect(file);
  if (!inspection?.info.mismatchMain10On8Bit) {
    return {
      blob: file,
      mismatchMain10On8Bit: false,
      headerFixed: false,
      fixUnavailableReason: null,
    };
  }
  const fix = await buildZeroCopyHevcProfileFix(file, inspection);
  return fix.ok
    ? {
        blob: fix.blob,
        mismatchMain10On8Bit: true,
        headerFixed: true,
        fixUnavailableReason: null,
      }
    : {
        blob: file,
        mismatchMain10On8Bit: true,
        headerFixed: false,
        fixUnavailableReason: fix.reason,
      };
}
