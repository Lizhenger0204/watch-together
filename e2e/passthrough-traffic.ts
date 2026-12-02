import { expect, type Page } from "@playwright/test";
import { expectPlaying } from "./p2p-media";

// BUG-012 E2E 的計量工具：收看端從加入前就累計每條連線的 `pt-data`，peer 關掉後總量照樣保留；
// 依分框標頭的 config 編號對回 `pt-ctl` 的 `config.tier`，分得出原片（第一層）與轉碼（第二層）的位元組。

declare global {
  interface Window {
    __ptTraffic: {
      /** `連線序號:config` → 收到的 `pt-data` 位元組（含 20 bytes 標頭）。 */
      bytes: Record<string, number>;
      /** `連線序號:config` → `pt-ctl` 宣告的層級。 */
      tiers: Record<string, string>;
    };
  }
}

/** 在頁面載入前掛上計量（要在 `goto` 之前呼叫）。 */
export async function trackPtTraffic(page: Page) {
  await page.addInitScript(() => {
    const traffic: Window["__ptTraffic"] = { bytes: {}, tiers: {} };
    window.__ptTraffic = traffic;
    let peers = 0;
    const watch = (peer: number, channel: RTCDataChannel) => {
      channel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (channel.label === "pt-ctl" && typeof data === "string") {
          try {
            const m = JSON.parse(data) as {
              type?: string;
              config?: number;
              tier?: string;
            };
            if (
              m.type === "config" &&
              typeof m.config === "number" &&
              (m.tier === "passthrough" || m.tier === "transcode")
            )
              // 降到第三層（tier: "live"）時房主會沿用當下 config 通知退出；
              // 不覆寫該 config 原本的資料層級，避免先前已收到的 pt-data 被算成 unknown。
              traffic.tiers[`${peer}:${m.config}`] = m.tier;
          } catch {
            // 不是 JSON 的控制訊息不計。
          }
          return;
        }
        if (channel.label !== "pt-data") return;
        const add = (header: ArrayBuffer, size: number) => {
          const config =
            header.byteLength >= 8 ? new DataView(header).getUint32(4) : -1;
          const key = `${peer}:${config}`;
          traffic.bytes[key] = (traffic.bytes[key] ?? 0) + size;
        };
        if (data instanceof ArrayBuffer) add(data, data.byteLength);
        else if (data instanceof Blob)
          void data
            .slice(0, 20)
            .arrayBuffer()
            .then((h) => add(h, data.size));
      });
    };
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        const peer = ++peers;
        this.addEventListener("datachannel", (e) => watch(peer, e.channel));
      }
    };
  });
}

/** 收看端到目前為止各層收到的 `pt-data` 位元組（`unknown` = 對不到 config 的資料）。 */
export function ptTraffic(page: Page) {
  return page.evaluate(() => {
    const out = { passthrough: 0, transcode: 0, unknown: 0 };
    const { bytes, tiers } = window.__ptTraffic;
    for (const [key, size] of Object.entries(bytes)) {
      const tier = tiers[key];
      if (tier === "passthrough" || tier === "transcode") out[tier] += size;
      else out.unknown += size;
    }
    return out;
  });
}

function inboundVideoBytes(viewer: Page) {
  return viewer.evaluate(async () => {
    let video = 0;
    for (const pc of window.observedPeers) {
      if (pc.connectionState === "closed") continue;
      for (const s of (await pc.getStats()).values())
        if (s.type === "inbound-rtp" && s.kind === "video")
          video += Number(s.bytesReceived ?? 0);
    }
    return { video, at: performance.now() };
  });
}

/**
 * 第三層影像的收到位元率：先確認畫面在前進再取樣，之後每次都等到新影格與播放進度，
 * 累積到至少 3 秒才取 RTP 差值（不固定睡）。
 */
export async function liveVideoBps(viewer: Page) {
  await expectPlaying(viewer);
  const before = await inboundVideoBytes(viewer);
  let after = before;
  while (after.at - before.at < 3000) {
    await expectPlaying(viewer);
    after = await inboundVideoBytes(viewer);
  }
  return ((after.video - before.video) * 8) / ((after.at - before.at) / 1000);
}

/** 房主每條連線的 video sender 參數（第三層的位元率上限與縮放）。 */
export function hostVideoParameters(host: Page) {
  return host.evaluate(() =>
    window.observedPeers
      .filter((pc) => pc.signalingState !== "closed")
      .map((pc) => {
        const sender = pc.getSenders().find((s) => s.track?.kind === "video");
        const encoding = sender?.getParameters().encodings[0];
        return {
          maxBitrate: encoding?.maxBitrate ?? null,
          scaleResolutionDownBy: encoding?.scaleResolutionDownBy ?? null,
        };
      }),
  );
}

const RESOLUTION_STEPS = ["720P", "900P", "1080P", "1440P", "2160P", "原片"];
const BITRATE_STEPS = ["8 Mbps", "10 Mbps", "15 Mbps", "25 Mbps", "40 Mbps"];

/**
 * 在畫質面板一次設定房間解析度與位元率（每條滑桿只送出一次，不經過中間檔位）。
 * `height`／`bitrate` 用面板上的文字開頭，例如 "1080P"、"8 Mbps"、"原片"。
 */
export async function setRoomQuality(
  host: Page,
  quality: { height: string; bitrate: string },
) {
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  for (const [label, steps, value] of [
    ["解析度", RESOLUTION_STEPS, quality.height],
    ["位元率", [...BITRATE_STEPS, "原片"], quality.bitrate],
  ] as const) {
    const slider = panel.getByLabel(label);
    const index = steps.indexOf(value);
    expect(index, `${label} 檔位 ${value}`).toBeGreaterThanOrEqual(0);
    await slider.fill(String(index));
    await slider.blur();
    await expect(slider).toHaveAttribute(
      "aria-valuetext",
      new RegExp(`^${value}`),
    );
  }
  await host.keyboard.press("Escape");
}
