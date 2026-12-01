import { useSyncExternalStore } from "react";
import { Notice } from "../../components/ui";
import type { ViewerSwarm } from "../passthrough/swarm/viewer";

/** 附錄 D §7 的上傳選項（Mbps，0 = 只下載）。 */
const OPTIONS = [0, 10, 30, 50, 100];

/** 附錄 G §5：收看者進房（房主已開啟互相轉送）時的提示。 */
const NOTICE =
  "這個房間開啟了『互相轉送』：你會和同房間的幾位已驗證成員直接連線，連線時彼此會看到 IP（不會給房間以外的人）；你也可能把已收到的片段轉送給他們。用手機網路或上傳較慢時，可以關閉『幫忙轉送』，只下載。";

const DEFAULT_OFF = {
  mobile: "偵測到手機或平板，預設只下載。",
  cellular: "偵測到行動網路或省流量模式，預設只下載。",
  device: "這台裝置的記憶體較少，預設只下載。",
} as const;

/** 收看者的「幫忙轉送」設定：只在房主對自己開啟散布時顯示，隨時可關。 */
export function SwarmRelaySetting({ swarm }: { swarm: ViewerSwarm }) {
  const view = useSyncExternalStore(swarm.subscribe, swarm.getView);
  if (!view.enabled) return null;
  return (
    <div
      className="grid gap-2 border-b border-zinc-200 bg-white px-4 py-3"
      data-testid="swarm-relay"
    >
      <Notice>{NOTICE}</Notice>
      <label className="flex items-center justify-between gap-3 text-sm text-zinc-800">
        <span>
          幫忙轉送
          <span className="block text-xs text-zinc-500">
            {view.defaultOff
              ? DEFAULT_OFF[view.defaultOff]
              : "把已收到的片段轉送給同房間的人（實際約用一半）"}
          </span>
        </span>
        <select
          className="rounded border border-zinc-300 px-2 py-1 text-sm"
          value={view.uploadMbps}
          data-testid="swarm-upload"
          onChange={(event) =>
            swarm.setUploadMbps(Number(event.currentTarget.value))
          }
        >
          {OPTIONS.map((mbps) => (
            <option key={mbps} value={mbps}>
              {mbps === 0 ? "不轉送（只下載）" : `上傳 ${mbps} Mbps`}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
