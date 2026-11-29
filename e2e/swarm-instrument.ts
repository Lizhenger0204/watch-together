import type { Page } from "@playwright/test";

// T-147（附錄 D §5）：在瀏覽器裡觀察收看者之間的 DataChannel，並可讓某一位竄改他轉送出去的資料。
// 竄改者把每則 sw-data 框（20 bytes 標頭之後）的前 16 bytes 換成固定記號；
// 其他人若把壞塊附加到 SourceBuffer 或再轉送出去，掃描得到這個記號。

export type SwarmCounters = {
  /** 從其他收看者收到的 sw-data 位元組。 */
  received: number;
  /** 送給其他收看者的 sw-data 框數。 */
  sent: number;
  /** 附加到 SourceBuffer 的資料中出現竄改記號的次數。 */
  appendedTampered: number;
  /** 自己（非竄改者）轉送的資料中出現竄改記號的次數。 */
  forwardedTampered: number;
  /** 在 pt-ctl 上送給房主的 `bad` 檢舉數。 */
  bad: number;
  /** 回報 `relay { on: true }`（開始幫忙轉送）的次數。 */
  relayOn: number;
};

declare global {
  interface Window {
    swarmCounters: SwarmCounters;
    swarmTamper: boolean;
  }
}

export async function instrumentSwarm(page: Page, tamper = false) {
  await page.addInitScript((tamperOn) => {
    const MARK = new TextEncoder().encode("TAMPERED-T147!!!");
    const HEADER = 20;
    window.swarmTamper = tamperOn;
    const counters: SwarmCounters = {
      received: 0,
      sent: 0,
      appendedTampered: 0,
      forwardedTampered: 0,
      bad: 0,
      relayOn: 0,
    };
    window.swarmCounters = counters;
    const bytesOf = (data: unknown): Uint8Array | null => {
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView(data))
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return null;
    };
    const marked = (bytes: Uint8Array) => {
      outer: for (let i = 0; i + MARK.length <= bytes.length; i++) {
        for (let j = 0; j < MARK.length; j++)
          if (bytes[i + j] !== MARK[j]) continue outer;
        return true;
      }
      return false;
    };

    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (
      this: RTCDataChannel,
      data: unknown,
    ) {
      if (this.label === "pt-ctl" && typeof data === "string")
        if (data.includes('"type":"bad"')) counters.bad++;
        else if (data.includes('"type":"relay","on":true')) counters.relayOn++;
      const bytes = this.label === "sw-data" ? bytesOf(data) : null;
      if (bytes) {
        counters.sent++;
        if (window.swarmTamper && bytes.length >= HEADER + MARK.length) {
          const copy = bytes.slice();
          copy.set(MARK, HEADER);
          return send.call(this, copy as never);
        }
        if (marked(bytes)) counters.forwardedTampered++;
      }
      return send.call(this, data as never);
    } as typeof RTCDataChannel.prototype.send;

    const descriptor = Object.getOwnPropertyDescriptor(
      RTCDataChannel.prototype,
      "onmessage",
    )!;
    Object.defineProperty(RTCDataChannel.prototype, "onmessage", {
      ...descriptor,
      set(this: RTCDataChannel, handler: ((e: MessageEvent) => void) | null) {
        const label = this.label;
        descriptor.set!.call(
          this,
          handler && label === "sw-data"
            ? (event: MessageEvent) => {
                counters.received += bytesOf(event.data)?.length ?? 0;
                handler.call(this, event);
              }
            : handler,
        );
      },
    });

    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (
      this: SourceBuffer,
      data: BufferSource,
    ) {
      const bytes = bytesOf(data);
      if (bytes && marked(bytes)) counters.appendedTampered++;
      return append.call(this, data);
    };
  }, tamper);
}

export const swarmCounters = (page: Page) =>
  page.evaluate(() => window.swarmCounters);
