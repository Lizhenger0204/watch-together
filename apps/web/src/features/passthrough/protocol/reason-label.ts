/**
 * P2P 轉碼失敗與降層原因的可讀繁體中文說明（docs/specs/passthrough.md §7）。
 * 房主端與收看端共用，確保兩端看到的降層說明一致。
 */

import { ROOM_QUALITY_FALLBACK_REASON } from "@project/shared";

const EXACT_FALLBACK_LABELS: Readonly<Record<string, string>> = {
  "no-source": "片源不支援轉碼",
  budget: "房主上傳頻寬預算不足",
  codec: "收看端不支援片源編碼",
  "package-init": "房主無法封裝初始化片段",
  relay: "經中繼伺服器連線",
  entry: "找不到合適的關鍵影格",
  [ROOM_QUALITY_FALLBACK_REASON]: "舊片段超過房間畫質",
  "transcode-slow": "播放中轉碼變慢",
  "transcode-trial-slow": "轉碼試轉速度不足",
  "transcode-timeout": "轉碼試轉逾時",
  "transcode-decoder": "房主電腦無法解碼片源來轉碼",
  "transcode-decoder-no-output": "房主的解碼器沒有輸出畫面",
  "transcode-decoder-incomplete": "房主的解碼器只輸出部分畫面",
  "transcode-bitrate": "轉碼無法符合原片位元率上限",
  "transcode-framerate": "此片源的片段無法套用房間 FPS",
  "transcode-encoder": "房主電腦的 H.264 編碼器無法使用",
  "transcode-error": "轉碼過程出錯",
  "transcode-pending": "轉碼準備中",
  "transcode-unavailable": "無法使用轉碼",
  "timeout-hello": "P2P 轉碼握手逾時",
  "timeout-probe": "編碼能力偵測逾時",
  "timeout-path": "連線路徑確認逾時",
  "timeout-ready": "播放器初始化逾時",
  "timeout-position": "定位對齊逾時",
  "timeout-transcode": "轉碼試測逾時",
  "fail-mse": "收看端 MSE 初始化失敗",
  "fail-append": "收看端影片附加失敗",
  "fail-quota": "收看端緩衝空間不足",
  "fail-position": "收看端定位失敗",
  quota: "收看端緩衝空間不足",
  "wait-wait-timeout": "緩衝等待逾時",
  "wait-timeout": "緩衝等待逾時",
  "wait-repeat": "頻繁緩衝降層",
  "ctl-closed": "資料頻道中斷",
  "data-stalled": "資料頻道重連後仍無法送出",
  silent: "控制頻道無回應",
  caps: "收看端瀏覽器不支援 MSE",
  chunk: "資料頻道封包上限過小",
  pause: "媒體軌切換失敗",
  hash: "片段校驗失敗",
  config: "P2P 轉碼設定無效",
  host: "房主切換為即時轉播",
  protocol: "協定錯誤",
};

/** 把引擎回報的第三層原因轉成給使用者看的短說明。 */
export function fallbackReasonLabel(reason: string): string {
  const exact = EXACT_FALLBACK_LABELS[reason];
  if (exact) return exact;
  if (reason.startsWith("protocol-")) return "協定錯誤";
  if (reason.startsWith("timeout-")) return "連線或定位逾時";
  if (reason.startsWith("fail-")) return "播放或解碼失敗";
  if (reason.startsWith("wait-")) return "緩衝等待降層";
  if (reason.startsWith("transcode-")) return "無法使用轉碼";
  return reason;
}

/** P2P 轉碼片源分析失敗的原因說明（房主端開關區顯示）。 */
export function sourceIssueLabel(reason: string): string {
  if (reason === "no-file") return "尚未選擇影片";
  if (reason === "no-video" || reason === "video-config")
    return "找不到可用的影像軌設定";
  if (reason === "mkv-encrypted") return "片源軌道已加密";
  if (reason === "mkv-content-encoding") return "片源軌道使用不支援的容器壓縮";
  if (reason.startsWith("interval")) return "影音長度或起點差距超過 1 秒";
  if (reason.startsWith("edit")) return "不支援的 edit list";
  if (reason.includes("codec")) return "影片編碼不支援";
  if (reason.startsWith("no-entry")) return "找不到可以開始播放的關鍵影格";
  if (reason.startsWith("sample-too-large")) return "單一影格超過 4 MiB 上限";
  if (
    reason.startsWith("sample-too-long") ||
    reason.startsWith("segment-too-long")
  )
    return "片段長度超過 2 秒上限";
  if (reason.startsWith("audio-segment-too-large"))
    return "音訊片段超過 4 MiB 上限";
  if (reason === "cts-offset-range") return "影格時間偏移超出範圍";
  if (reason.startsWith("mkv") || reason.startsWith("mp4"))
    return "時間軸驗證沒通過";
  if (
    reason === "demux" ||
    reason === "source-error" ||
    reason.startsWith("demux:") ||
    reason.startsWith("source-error:")
  )
    return "容器解析失敗";
  return "無法分析這個片源";
}

/** 房主端顯示的完整片源失敗說明（中文原因＋原始原因碼，便於排查）。 */
export function sourceIssueDetail(reason: string): string {
  return `${sourceIssueLabel(reason)}・${reason}`;
}
