/**
 * RTCDataChannel 的最小介面（P2P 轉碼的 `pt-ctl`／`pt-data`，ADR 0007 附錄 B §1）。
 *
 * 瀏覽器的 RTCDataChannel 在結構上就符合這個介面，adapter 直接交出原生物件；
 * 單元測試用 `data-channel-fake.ts` 的 `FakeRtcDataChannel`。
 */
export interface RtcDataChannel {
  readonly label: string;
  readonly id: number | null;
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: BinaryType;
  send(data: string): void;
  send(data: ArrayBuffer): void;
  send(data: ArrayBufferView<ArrayBuffer>): void;
  close(): void;
  onopen: ((event: Event) => void) | null;
  onclose: ((event: Event) => void) | null;
  onerror: ((event: RTCErrorEvent) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onbufferedamountlow: ((event: Event) => void) | null;
}

/** ondatachannel 事件（收看端收到房主開的頻道）。 */
export interface RtcDataChannelEvent {
  readonly channel: RtcDataChannel;
}

/** P2P 轉碼用的頻道名稱（附錄 B §1）。 */
export const PT_CONTROL_LABEL = "pt-ctl";
export const PT_DATA_LABEL = "pt-data";
