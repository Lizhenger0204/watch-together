import type { RoomInfo } from "@project/shared";
import { Notice } from "../../components/ui";
import {
  P2PStreamSettings,
  type P2PStreamSettingsProps,
} from "./P2PStreamSettings";
import { formatMbps, uploadHint } from "./room-state";

export function StreamSettings({
  room,
  viewers,
  bitrate,
  onLockedChange,
  passthrough,
}: {
  /** P2P 轉碼串流設定。 */
  passthrough?: P2PStreamSettingsProps;
  room: RoomInfo;
  viewers: number;
  /** 開播前每位收看者的預估上傳（bps，`HostSession.uploadEstimate`，不用量測值）；直播中 null，不顯示預估。 */
  bitrate: number | null;
  onLockedChange: (locked: boolean) => void;
}) {
  const upload = uploadHint(room.mode, bitrate, viewers);
  return (
    <section className="px-4 py-3.5">
      <h3 className="mb-3 text-xs font-semibold text-zinc-500">播放設定</h3>
      <div className="grid gap-4">
        {upload && (
          <Notice tone={upload.warn ? "warning" : "info"}>
            {viewers} 位收看者，預估上傳 {formatMbps(upload.total)}。
            {upload.warn && "超過 60 Mbps，建議調低畫質。"}
          </Notice>
        )}
        {passthrough && room.mode === "p2p" && (
          <P2PStreamSettings {...passthrough} />
        )}
        <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-zinc-100 pt-3 text-sm text-zinc-800">
          <span>
            鎖定房間
            <span className="block text-xs text-zinc-500">
              鎖定後新成員無法加入
            </span>
          </span>
          <input
            type="checkbox"
            className="size-4 accent-[#0072b2]"
            checked={room.locked}
            onChange={(event) => onLockedChange(event.currentTarget.checked)}
          />
        </label>
      </div>
    </section>
  );
}
