/**
 * 測試用 fake RTCDataChannel（testing.md）。
 *
 * - `createDataChannel` 建出的頻道一開始是 `connecting`，測試用 `open()` 開啟。
 * - `send` 把資料記在 `sent`，`bufferedAmount` 由測試自行設定（模擬 SCTP 佇列）。
 * - `link(a, b)` 把兩個 fake 接起來：一邊 `send` 時另一邊收到 `message`。
 * - `close()` 會讓兩邊都進入 `closed` 並派發 `close`。
 */
import type { RtcDataChannel } from "./data-channel";

type Payload = string | ArrayBuffer | ArrayBufferView<ArrayBuffer>;

let nextChannelId = 0;

export class FakeRtcDataChannel implements RtcDataChannel {
  readyState: RTCDataChannelState = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = "blob";
  readonly id: number | null;
  readonly sent: Payload[] = [];
  peer?: FakeRtcDataChannel;

  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  onerror: ((event: RTCErrorEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onbufferedamountlow: ((event: Event) => void) | null = null;

  constructor(
    readonly label: string,
    readonly init: RTCDataChannelInit = {},
    id?: number,
  ) {
    this.id = id ?? init.id ?? nextChannelId++;
  }

  send(data: string): void;
  send(data: ArrayBuffer): void;
  send(data: ArrayBufferView<ArrayBuffer>): void;
  send(data: Payload): void {
    if (this.readyState !== "open") {
      throw new DOMException("頻道尚未開啟", "InvalidStateError");
    }
    this.sent.push(data);
    this.peer?.receive(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.(new Event("close"));
    const peer = this.peer;
    this.peer = undefined;
    if (peer && peer.peer === this) peer.close();
  }

  // ── 測試控制用 ─────────────────────────────────────────

  open(): void {
    if (this.readyState !== "connecting") return;
    this.readyState = "open";
    this.onopen?.(new Event("open"));
  }

  receive(data: Payload): void {
    if (this.readyState !== "open") return;
    const value =
      typeof data === "string" || data instanceof ArrayBuffer
        ? data
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.onmessage?.(new MessageEvent("message", { data: value }));
  }

  drain(amount = this.bufferedAmount): void {
    this.bufferedAmount = Math.max(0, this.bufferedAmount - amount);
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold)
      this.onbufferedamountlow?.(new Event("bufferedamountlow"));
  }
}

/** 把兩端接起來並開啟（模擬 SCTP 連通）。 */
export function linkFakeChannels(a: FakeRtcDataChannel, b: FakeRtcDataChannel) {
  a.peer = b;
  b.peer = a;
  a.open();
  b.open();
}
