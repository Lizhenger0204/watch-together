/**
 * P2P 轉碼的傳輸層掛勾（streaming.md §9「P2P 轉碼掛勾」，ADR 0007 D10）。
 *
 * 只有 P2P 支援；`passthrough` 選項省略時傳輸層的行為與 T-141 之前完全相同
 * （不開 DataChannel、不呼叫掛勾）。轉發模式忽略這個選項。
 */
import type { Unsubscribe } from "./common/emitter";
import type { RtcDataChannel } from "./common/data-channel";

/** 房主端：每條 `RTCPeerConnection` 一個 link（ICE restart、Safari 模式重新協商沿用同一個）。 */
export interface HostPeerLink {
  readonly memberId: string;
  /** `pt-ctl`：第一次 offer 前建立的可靠有序 JSON 頻道。 */
  readonly control: RtcDataChannel;
  /** 在同一條連線上開一條新的 `pt-data`（可靠有序、`binaryType = 'arraybuffer'`）。 */
  openData(): RtcDataChannel;
  /** 重建停滯的 SCTP 連線；同一收看者的一次連線只自動重建一次。 */
  recoverDataChannels?(): boolean;
  /** 自動重建後沿用較低的資料送出上限。 */
  readonly recoveringDataChannels?: boolean;
  /**
   * 媒體暫停旗標（ADR 0007 附錄 C §5）：`true` 時兩個 sender 都 `replaceTrack(null)`，
   * 之後換片、播完重播、`setQuality`、重新協商都維持 null；`false` 時恢復當下的 track。
   * 不重新協商。失敗時 reject（同時走 `onError` 的 `TRACK_ERROR`）。
   */
  setMediaPaused(paused: boolean): Promise<void>;
  readonly mediaPaused: boolean;
  /** SCTP 協商後的單則上限；尚未協商時為 null。 */
  readonly sctpMaxMessageSize: number | null;
  /** TURN 閘門（附錄 H）的記錄用；判斷一律用 `path`。 */
  getStats(): Promise<RTCStatsReport>;
  /** 目前的路徑（附錄 H）：ICE 連通且選中的 pair 兩端都不是 relay ⇒ `direct`；其他（含讀不到）⇒ `unknown`／`relay`。 */
  path(): "direct" | "relay" | "unknown";
  /** ICE 狀態改變、選中的 pair 改變、房主發起 ICE restart（建立 restart offer 的那一刻）時通知。 */
  onPathChange(handler: () => void): Unsubscribe;
  /** 這條連線被關閉或被新連線取代時 abort；之後 link 的方法都不再有效。 */
  readonly closed: AbortSignal;
}

/** 收看端：每條 `RTCPeerConnection` 一個 link。 */
export interface ViewerPeerLink {
  /** 房主的 memberId（offer 的 from）。 */
  readonly hostId: string;
  /** 房主開的頻道；先重播已收到的頻道，再通知之後新到的。 */
  onDataChannel(handler: (channel: RtcDataChannel) => void): Unsubscribe;
  readonly sctpMaxMessageSize: number | null;
  getStats(): Promise<RTCStatsReport>;
  /** 自己到房主的路徑（附錄 H，與房主端同一份判定）：只用來決定本機的中繼提示。 */
  path(): "direct" | "relay" | "unknown";
  /** ICE 狀態或選中的 pair 改變時通知。 */
  onPathChange(handler: () => void): Unsubscribe;
  readonly closed: AbortSignal;
}

export interface HostPassthroughHook {
  onPeerLink(link: HostPeerLink): void;
}

export interface ViewerPassthroughHook {
  onPeerLink(link: ViewerPeerLink): void;
}
