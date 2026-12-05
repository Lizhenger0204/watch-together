import type { Page } from "@playwright/test";

declare global {
  interface Window {
    ptHostRate?: { at: number; bytes: number }[];
  }
}

/** 以房主同一個時鐘統計全部 pt-data 頻道的媒體酬載。 */
export async function installHostRateTrace(page: Page) {
  await page.addInitScript(() => {
    const samples: NonNullable<Window["ptHostRate"]> = [];
    window.ptHostRate = samples;
    let bytes = 0;
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (
      this: RTCDataChannel,
      data: unknown,
    ) {
      send.call(this, data as never);
      if (
        this.label === "pt-data" &&
        (data instanceof ArrayBuffer || ArrayBuffer.isView(data))
      )
        bytes += Math.max(0, data.byteLength - 20);
    } as typeof send;
    setInterval(() => samples.push({ at: performance.now(), bytes }), 1000);
  });
}

export async function peakHostRate(page: Page) {
  const samples = (await page.evaluate(() => window.ptHostRate)) ?? [];
  let start = 0;
  let peak = 0;
  for (const end of samples) {
    while (samples[start + 1] && end.at - samples[start + 1]!.at >= 9950)
      start++;
    const first = samples[start]!;
    if (end.at - first.at >= 9950)
      peak = Math.max(
        peak,
        ((end.bytes - first.bytes) * 8000) / (end.at - first.at),
      );
  }
  return peak;
}
