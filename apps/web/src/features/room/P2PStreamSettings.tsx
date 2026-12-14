import { Notice } from "../../components/ui";
import { PASSTHROUGH_UPLOAD_OPTIONS } from "../../lib/storage";
import type { PreprocessedInfo } from "../passthrough/host/engine-view";
import {
  formatPreprocessStatus,
  type PreprocessProgress,
} from "../passthrough/preprocess";
import {
  fallbackReasonLabel,
  sourceIssueLabel,
} from "../passthrough/protocol/reason-label";

export interface FallbackNotice {
  memberId: string;
  nickname: string;
  reason: string;
}

export interface P2PStreamSettingsProps {
  /** 全房等待中的暱稱（附錄 I §6）；沒有等待時 null。 */
  waitingNames: string[] | null;
  onSkipWait: () => void;
  onKeepPaused: () => void;
  /** 上傳頻寬（bit/s，房間預算 = × 0.7，ADR 0007 D4）。 */
  uploadBps: number;
  onUploadChange: (bps: number) => void;
  analyzing: boolean;
  preprocessing?: PreprocessProgress | null;
  preprocessed?: PreprocessedInfo | null;
  sourceIssue: string | null;
  audioNotice: string | null;
  /** 落到第三層的成員與可讀原因（passthrough.md §7）。 */
  fallbackNotices?: readonly FallbackNotice[];
  /** 第二層（轉碼）不能用的原因碼與診斷字串（passthrough.md §8）。 */
  transcodeIssue?: { reason: string; detail: string } | null;
  /** 「收看者互相轉送」（種子式散布，ADR 0007 D13）；預設關閉，直播中也能切換。 */
  swarmOn: boolean;
  onSwarmChange: (on: boolean) => void;
}

/** 附錄 G §5：房主開啟時的提示。 */
const SWARM_NOTICE =
  "開啟『收看者互相轉送』後，收看者會把收到的影片片段轉送給同房間的其他人，減輕你的上傳負擔。被安排互相連線的成員，在連線時就會看到對方的網路位址（IP），即使最後沒連上；本服務只會把你的 IP 交給這個房間裡、正和你建立連線的已驗證成員。每個片段都會用你這邊發出的校驗碼檢查，被改過的資料會被丟掉。";

/** P2P 的頻寬、散布與狀態。 */
export function P2PStreamSettings({
  analyzing,
  preprocessing = null,
  preprocessed = null,
  sourceIssue,
  audioNotice,
  fallbackNotices = [],
  transcodeIssue = null,
  uploadBps,
  onUploadChange,
  waitingNames,
  onSkipWait,
  onKeepPaused,
  swarmOn,
  onSwarmChange,
}: P2PStreamSettingsProps) {
  return (
    <div className="grid gap-2">
      {waitingNames && (
        <div
          className="grid gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900"
          role="status"
        >
          <span>等待 {waitingNames.join("、")} 緩衝中…</span>
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded bg-[#0072b2] px-2 py-1 text-xs text-white"
              onClick={onSkipWait}
            >
              略過並繼續
            </button>
            <button
              type="button"
              className="rounded border border-zinc-300 px-2 py-1 text-xs"
              onClick={onKeepPaused}
            >
              保持暫停
            </button>
          </div>
        </div>
      )}
      {analyzing && <Notice>正在分析片源…</Notice>}
      {preprocessing && (
        <Notice>{formatPreprocessStatus(preprocessing)}</Notice>
      )}
      {preprocessed && (
        <Notice>
          <span data-testid="passthrough-preprocessed">
            已預處理成 {preprocessed.width}×{preprocessed.height}（原片{" "}
            {preprocessed.sourceWidth}×{preprocessed.sourceHeight}）
          </span>
        </Notice>
      )}
      {sourceIssue && (
        <Notice tone="warning">
          <span data-testid="passthrough-source-issue">
            這個片源無法使用轉碼（{sourceIssueLabel(sourceIssue)}
            ），全部收看者改用即時轉播（代碼：{sourceIssue}）。
          </span>
        </Notice>
      )}
      {fallbackNotices.length > 0 && (
        <Notice tone="warning">
          <span data-testid="passthrough-fallback-notice">
            已改用即時轉播：
            {fallbackNotices
              .map((item) => `${item.nickname}（${item.reason}）`)
              .join("、")}
          </span>
        </Notice>
      )}
      {transcodeIssue && (
        <Notice tone="warning">
          <span data-testid="passthrough-transcode-issue">
            轉碼無法使用（{fallbackReasonLabel(transcodeIssue.reason)}
            ）：需要轉碼的收看者改用即時轉播，畫質照房間設定。
            <span className="block break-all text-xs text-zinc-600">
              診斷：{transcodeIssue.reason} {transcodeIssue.detail}
            </span>
          </span>
        </Notice>
      )}
      {audioNotice && (
        <Notice tone="warning">
          音軌格式不支援 P2P 轉碼傳輸，收看者只會收到影像；建議換音軌或轉檔。
        </Notice>
      )}
      <label className="flex items-center justify-between gap-3 text-sm text-zinc-800">
        <span>
          我的上傳頻寬
          <span className="block text-xs text-zinc-500">
            依上傳預算自動限制畫質上限與分配層級
          </span>
        </span>
        <select
          className="rounded border border-zinc-300 px-2 py-1 text-sm"
          value={Math.round(uploadBps / 1e6)}
          data-testid="passthrough-upload"
          onChange={(event) =>
            onUploadChange(Number(event.currentTarget.value) * 1e6)
          }
        >
          {PASSTHROUGH_UPLOAD_OPTIONS.map((mbps) => (
            <option key={mbps} value={mbps}>
              {mbps} Mbps
            </option>
          ))}
        </select>
      </label>
      <label className="flex cursor-pointer items-center justify-between gap-3 text-sm text-zinc-800">
        <span>
          收看者互相轉送
          <span className="block text-xs text-zinc-500">
            上傳不夠時由收看者分攤轉送；只在 P2P 直連的收看者之間
          </span>
        </span>
        <input
          type="checkbox"
          className="size-4 accent-[#0072b2]"
          checked={swarmOn}
          data-testid="swarm-switch"
          onChange={(event) => onSwarmChange(event.currentTarget.checked)}
        />
      </label>
      {swarmOn && <Notice>{SWARM_NOTICE}</Notice>}
    </div>
  );
}
