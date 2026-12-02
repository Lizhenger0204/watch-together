import { expect, type Page } from "@playwright/test";
import { expectPlaying } from "./p2p-media";

// BUG-012 E2E 的計量工具：收看端從加入前就累計每條連線的 `pt-data`，peer 關掉後總量照樣保留；
// 依分框標頭的 config 編號對回 `pt-ctl` 的 `config.tier`，分得出原片（第一層）與轉碼（第二層）的位元組。

declare global {
  interface Window {
    __ptTraffic: {
      /** `連線序號:config` → 資料位元組（含標頭）與宣告的層級。 */
      bytes: Record<string, number>;
      tiers: Record<string, string>;
      originalAfterSwitch: number;
      watchQuality: boolean;
      qualityApplied: boolean;
    };
  }
}

/** 在頁面載入前掛上計量（要在 `goto` 之前呼叫）。 */
export async function trackPtTraffic(
  page: Page,
  direction: "incoming" | "outgoing" = "incoming",
  quality?: { height?: number; fps?: number; bitrate?: number },
) {
  await page.addInitScript(
    ({ direction, quality }) => {
      const traffic: Window["__ptTraffic"] = {
        bytes: {},
        tiers: {},
        originalAfterSwitch: 0,
        watchQuality: false,
        qualityApplied: false,
      };
      window.__ptTraffic = traffic;
      if (quality) {
        const expected = Object.entries(quality);
        const Socket = window.WebSocket;
        window.WebSocket = class extends Socket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            // 早於應用程式註冊的 onmessage；同一事件內隨即套用新畫質。
            this.addEventListener("message", (event: MessageEvent<unknown>) => {
              if (
                !traffic.watchQuality ||
                traffic.qualityApplied ||
                typeof event.data !== "string"
              )
                return;
              const message = JSON.parse(event.data) as {
                type: string;
                room?: { quality?: Record<string, number | string> };
              };
              if (
                message.type === "room:updated" &&
                expected.every(
                  ([key, value]) => message.room?.quality?.[key] === value,
                )
              )
                traffic.qualityApplied = true;
            });
          }
        };
      }
      let peers = 0;

      const record = (peer: number, label: string, data: unknown) => {
        if (label === "pt-ctl" && typeof data === "string") {
          let m: { type?: string; config?: number; tier?: string };
          try {
            m = JSON.parse(data) as typeof m;
          } catch {
            return;
          }
          if (!m) return;
          if (m.type !== "config" || typeof m.config !== "number") return;
          // 第三層通知可能沿用原片 config。保留該 config 原本的資料層級。
          if (m.tier === "passthrough" || m.tier === "transcode")
            traffic.tiers[`${peer}:${m.config}`] = m.tier;
          return;
        }
        if (label !== "pt-data") return;
        const add = (header: DataView, size: number) => {
          const config = header.byteLength >= 8 ? header.getUint32(4) : -1;
          const key = `${peer}:${config}`;
          traffic.bytes[key] = (traffic.bytes[key] ?? 0) + size;
          if (traffic.qualityApplied && traffic.tiers[key] === "passthrough")
            traffic.originalAfterSwitch += size;
        };
        if (ArrayBuffer.isView(data))
          add(
            new DataView(data.buffer, data.byteOffset, data.byteLength),
            data.byteLength,
          );
        else if (data instanceof ArrayBuffer)
          add(new DataView(data), data.byteLength);
        else if (data instanceof Blob)
          void data
            .slice(0, 20)
            .arrayBuffer()
            .then((h) => add(new DataView(h), data.size));
      };

      const Native = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        private readonly peer = ++peers;

        constructor(config?: RTCConfiguration) {
          super(config);
          if (direction === "incoming")
            this.addEventListener("datachannel", ({ channel }) => {
              channel.addEventListener(
                "message",
                (event: MessageEvent<unknown>) =>
                  record(this.peer, channel.label, event.data),
              );
            });
        }

        override createDataChannel(
          label: string,
          options?: RTCDataChannelInit,
        ) {
          const channel = super.createDataChannel(label, options);
          if (direction === "outgoing") {
            const send = channel.send.bind(channel) as (data: unknown) => void;
            channel.send = (data: unknown) => {
              send(data);
              record(this.peer, label, data);
            };
          }
          return channel;
        }
      };
    },
    { direction, quality },
  );
}

export async function armQualityTraffic(host: Page) {
  await host.evaluate(() => {
    window.__ptTraffic.watchQuality = true;
  });
}

export async function expectNoOriginalAfterQuality(host: Page) {
  expect(
    await host.evaluate(() => ({
      applied: window.__ptTraffic.qualityApplied,
      originalBytes: window.__ptTraffic.originalAfterSwitch,
    })),
  ).toEqual({ applied: true, originalBytes: 0 });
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
          maxFramerate: encoding?.maxFramerate ?? null,
          scaleResolutionDownBy: encoding?.scaleResolutionDownBy ?? null,
        };
      }),
  );
}

const RESOLUTION_STEPS = ["720P", "900P", "1080P", "1440P", "2160P", "原片"];
const BITRATE_STEPS = [
  "8 Mbps",
  "10 Mbps",
  "15 Mbps",
  "25 Mbps",
  "40 Mbps",
  "原片",
];
const FPS_STEPS = ["24 FPS", "30 FPS", "60 FPS", "原片"];

/**
 * 在畫質面板一次設定指定的房間畫質（每條滑桿只送出一次，不經過中間檔位）。
 * 檔位用面板上的文字開頭，例如 "1080P"、"8 Mbps"、"原片"。
 */
export async function setRoomQuality(
  host: Page,
  quality: { height?: string; bitrate?: string; fps?: string },
  inspect?: (panel: ReturnType<Page["getByRole"]>) => Promise<void>,
) {
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  for (const [label, steps, value] of [
    ["解析度", RESOLUTION_STEPS, quality.height],
    ["位元率", BITRATE_STEPS, quality.bitrate],
    ["FPS", FPS_STEPS, quality.fps],
  ] as const) {
    if (!value) continue;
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
  await inspect?.(panel);
  await host.keyboard.press("Escape");
}
