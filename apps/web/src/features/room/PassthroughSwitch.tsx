import { Notice } from "../../components/ui";
import { PASSTHROUGH_UPLOAD_OPTIONS } from "../../lib/storage";
import {
  fallbackReasonLabel,
  sourceIssueLabel,
} from "../passthrough/protocol/reason-label";

export interface FallbackNotice {
  memberId: string;
  nickname: string;
  reason: string;
}

export interface PassthroughSwitchProps {
  /** 全房等待中的暱稱（附錄 I §6）；沒有等待時 null。 */
  waitingNames: string[] | null;
  onSkipWait: () => void;
  onKeepPaused: () => void;
  /** 上傳頻寬（bit/s，房間預算 = × 0.7，ADR 0007 D4）。 */
  uploadBps: number;
  onUploadChange: (bps: number) => void;
  on: boolean;
  /** 直播中不能切換（pt-ctl 要在第一次 offer 前建立）。 */
  disabled: boolean;
  analyzing: boolean;
  sourceIssue: string | null;
  audioNotice: string | null;
  /** 落到第三層的成員與可讀原因（passthrough.md §7）。 */
  fallbackNotices?: readonly FallbackNotice[];
  /** 第二層（轉碼）不能用的原因碼與診斷字串（passthrough.md §8）。 */
  transcodeIssue?: { reason: string; detail: string } | null;
  onChange: (on: boolean) => void;
  /** 「收看者互相轉送」（種子式散布，ADR 0007 D13）；預設關閉，直播中也能切換。 */
  swarmOn: boolean;
  onSwarmChange: (on: boolean) => void;
}

/** 附錄 G §5：房主開啟時的提示。 */
const SWARM_NOTICE =
  "開啟『收看者互相轉送』後，收看者會把收到的影片片段轉送給同房間的其他人，減輕你的上傳負擔。被安排互相連線的成員，在連線時就會看到對方的網路位址（IP），即使最後沒連上；本服務只會把你的 IP 交給這個房間裡、正和你建立連線的已驗證成員。每個片段都會用你這邊發出的校驗碼檢查，被改過的資料會被丟掉。";

/** 房主本機的「原片直送（實驗）」開關（ADR 0007；預設關閉）。 */
export function PassthroughSwitch({
  on,
  disabled,
  analyzing,
  sourceIssue,
  audioNotice,
  fallbackNotices = [],
  transcodeIssue = null,
  onChange,
  uploadBps,
  onUploadChange,
  waitingNames,
  onSkipWait,
  onKeepPaused,
  swarmOn,
  onSwarmChange,
}: PassthroughSwitchProps) {
  return (
    <div className="grid gap-2 border-t border-zinc-100 pt-3">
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
      <label className="flex cursor-pointer items-center justify-between gap-3 text-sm text-zinc-800">
        <span>
          原片直送（實驗）
          <span className="block text-xs text-zinc-500">
            直接送出原片畫質，不重新編碼；只在 P2P 模式、開播前設定
          </span>
        </span>
        <input
          type="checkbox"
          className="size-4 accent-[#0072b2]"
          checked={on}
          disabled={disabled}
          data-testid="passthrough-switch"
          onChange={(event) => onChange(event.currentTarget.checked)}
        />
      </label>
      {on && analyzing && <Notice>正在分析片源…</Notice>}
      {on && sourceIssue && (
        <Notice tone="warning">
          <span data-testid="passthrough-source-issue">
            這個片源無法原片直送（{sourceIssueLabel(sourceIssue)}
            ），全部收看者改用即時轉播（代碼：{sourceIssue}）。
          </span>
        </Notice>
      )}
      {on && fallbackNotices.length > 0 && (
        <Notice tone="warning">
          <span data-testid="passthrough-fallback-notice">
            已改用即時轉播：
            {fallbackNotices
              .map((item) => `${item.nickname}（${item.reason}）`)
              .join("、")}
          </span>
        </Notice>
      )}
      {on && transcodeIssue && (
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
      {on && audioNotice && (
        <Notice tone="warning">
          音軌格式不支援原片直送，收看者只會收到影像；建議換音軌或轉檔。
        </Notice>
      )}
      {on && (
        <label className="flex items-center justify-between gap-3 text-sm text-zinc-800">
          <span>
            我的上傳頻寬
            <span className="block text-xs text-zinc-500">
              放不下原片的人改用即時轉播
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
      )}
      {on && (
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
      )}
      {on && swarmOn && <Notice>{SWARM_NOTICE}</Notice>}
      {on && (
        <Notice tone="warning">
          收看者會拿到原片的壓縮資料（包含尚未播出的約 20
          秒），技術上可以完整存下。
        </Notice>
      )}
    </div>
  );
}
