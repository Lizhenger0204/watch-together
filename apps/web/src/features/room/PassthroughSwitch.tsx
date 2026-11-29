import { Notice } from "../../components/ui";

/** 原片直送失敗原因（拆檔、時間軸驗證）給房主看的說明。 */
function issueText(reason: string): string {
  if (reason.startsWith("interval")) return "影音長度或起點不一致";
  if (reason.startsWith("edit")) return "不支援的 edit list";
  if (reason.includes("codec")) return "影片編碼不支援";
  if (reason.startsWith("no-entry")) return "找不到可以開始播放的關鍵影格";
  if (reason.startsWith("mkv") || reason.startsWith("mp4"))
    return "時間軸驗證沒通過";
  return "無法分析這個片源";
}

const UPLOAD_OPTIONS = [20, 50, 100, 200, 500, 1000];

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
  onChange: (on: boolean) => void;
}

/** 房主本機的「原片直送（實驗）」開關（ADR 0007；預設關閉）。 */
export function PassthroughSwitch({
  on,
  disabled,
  analyzing,
  sourceIssue,
  audioNotice,
  onChange,
  uploadBps,
  onUploadChange,
  waitingNames,
  onSkipWait,
  onKeepPaused,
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
            {UPLOAD_OPTIONS.map((mbps) => (
              <option key={mbps} value={mbps}>
                {mbps} Mbps
              </option>
            ))}
          </select>
        </label>
      )}
      {on && (
        <Notice tone="warning">
          收看者會拿到原片的壓縮資料（包含尚未播出的約 20
          秒），技術上可以完整存下。
        </Notice>
      )}
      {on && analyzing && <Notice>正在分析片源…</Notice>}
      {on && sourceIssue && (
        <Notice tone="warning">
          這個片源無法原片直送（{issueText(sourceIssue)}
          ），全部收看者改用即時轉播。
        </Notice>
      )}
      {on && audioNotice && (
        <Notice tone="warning">
          音軌格式不支援原片直送，收看者只會收到影像；建議換音軌或轉檔。
        </Notice>
      )}
    </div>
  );
}
