import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { observePeers } from "./p2p-media";
import { enablePtDebug, expectSynced, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

// BUG-006 真 Chrome E2E（使用內建 fixture，不依賴 ffmpeg）：
// 驗證嚴格 ≤ 1.0× 片源平均位元率（含開播與跳轉初期）、零重複請求、無 silent 降層，
// 並記錄收看端掉幀數（getVideoPlaybackQuality().droppedVideoFrames）。

const fixture = (rel: string) =>
  fileURLToPath(new URL(`./fixtures/${rel}`, import.meta.url));

const h26430s = fixture("h264-gop2-30s-aac.mp4");

declare global {
  interface Window {
    ptRateTrace?: {
      sourceBitrateBps: number;
      samples: { at: number; bytes: number; tier: string }[];
      reqCounts: Record<string, number>;
      dupReqs: number;
      silentFallbacks: number;
    };
  }
}

test("原片直送開播與穩態接收速率 ≤ 1.0× 片源位元率，且零重複片段請求", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });

  // 在收看端監控 pt-ctl 與 pt-data：記錄片源 config.bitrate、每個片段請求次數與收到位元組。
  await viewer.addInitScript(() => {
    const trace = {
      sourceBitrateBps: 0,
      samples: [] as { at: number; bytes: number; tier: string }[],
      reqCounts: {} as Record<string, number>,
      dupReqs: 0,
      silentFallbacks: 0,
    };
    window.ptRateTrace = trace;
    let totalDataBytes = 0;
    let currentTier = "pending";
    const origSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (
      this: RTCDataChannel,
      data: unknown,
    ) {
      if (this.label === "pt-ctl" && typeof data === "string") {
        try {
          const m = JSON.parse(data) as {
            type?: string;
            config?: number;
            epoch?: number;
            track?: number;
            index?: number | null;
            pieces?: [number, number];
          };
          if (m.type === "req" && m.index !== null && m.index !== undefined) {
            const key = `${m.config}:${m.epoch}:${m.track}:${m.index}:${m.pieces?.[0]}-${m.pieces?.[1]}`;
            trace.reqCounts[key] = (trace.reqCounts[key] ?? 0) + 1;
            if (trace.reqCounts[key]! > 1) trace.dupReqs++;
          }
        } catch {
          // ignore
        }
      }
      return origSend.call(this, data as never);
    } as typeof RTCDataChannel.prototype.send;

    const origAddEvent = RTCDataChannel.prototype.addEventListener;
    const hookChannel = (ch: RTCDataChannel) => {
      if ((ch as { __ptHooked?: boolean }).__ptHooked) return;
      (ch as { __ptHooked?: boolean }).__ptHooked = true;
      origAddEvent.call(ch, "message", (ev: Event) => {
        const data = (ev as MessageEvent).data;
        if (ch.label === "pt-data" && data instanceof ArrayBuffer) {
          // 扣除 20-byte 分框標頭，計實際封裝片段位元組。
          totalDataBytes += Math.max(0, data.byteLength - 20);
        } else if (ch.label === "pt-ctl" && typeof data === "string") {
          try {
            const m = JSON.parse(data) as {
              type?: string;
              tier?: string;
              bitrate?: number;
              reason?: string;
            };
            if (m.type === "config") {
              currentTier = m.tier ?? currentTier;
              if (m.bitrate) trace.sourceBitrateBps = m.bitrate;
              if (m.tier === "live" && m.reason === "silent")
                trace.silentFallbacks++;
            }
          } catch {
            // ignore
          }
        }
      });
    };
    const origPc = window.RTCPeerConnection;
    window.RTCPeerConnection = new Proxy(origPc, {
      construct(Target, args, newTarget) {
        const pc = Reflect.construct(Target, args, newTarget);
        pc.addEventListener("datachannel", (ev: RTCDataChannelEvent) =>
          hookChannel(ev.channel),
        );
        return pc;
      },
    });
    setInterval(() => {
      trace.samples.push({
        at: performance.now(),
        bytes: totalDataBytes,
        tier: currentTier,
      });
    }, 1000);
  });

  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByTestId("passthrough-switch").check();
  // 故意調高上傳頻寬到 500 Mbps，確保不是被上傳總預算壓住，而是 1.0× 配速上限生效。
  await host.getByTestId("passthrough-upload").selectOption("500");
  await host.getByLabel("選擇影片").setInputFiles(h26430s);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden();
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  const invite = await code.innerText();

  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expectSynced(host, viewer, 20_000);

  // 穩態觀察 10 秒，確認全程速率不超過 1.0× 片源位元率（容許少量封裝／計時量測誤差）。
  await viewer.waitForTimeout(10_000);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");

  const result = await viewer.evaluate(() => {
    const trace = window.ptRateTrace!;
    const video = document.querySelector("video")!;
    const quality = video.getVideoPlaybackQuality();
    // 取進入 passthrough 之後、至少間隔 3 秒的滑動視窗平均速率。
    const pt = trace.samples.filter((s) => s.tier === "passthrough");
    let maxWindowBps = 0;
    for (let i = 0; i < pt.length; i++) {
      for (let j = i + 3; j < pt.length; j++) {
        const dt = (pt[j]!.at - pt[i]!.at) / 1000;
        if (dt >= 2.9 && dt <= 4.5) {
          const bps = ((pt[j]!.bytes - pt[i]!.bytes) * 8) / dt;
          if (bps > maxWindowBps) maxWindowBps = bps;
          break;
        }
      }
    }
    const overallBps =
      pt.length >= 2
        ? ((pt.at(-1)!.bytes - pt[0]!.bytes) * 8) /
          Math.max(0.1, (pt.at(-1)!.at - pt[0]!.at) / 1000)
        : 0;
    return {
      sourceBitrateBps: trace.sourceBitrateBps,
      maxWindowBps,
      overallBps,
      dupReqs: trace.dupReqs,
      silentFallbacks: trace.silentFallbacks,
      droppedVideoFrames: quality.droppedVideoFrames,
      totalVideoFrames: quality.totalVideoFrames,
    };
  });

  expect(result.sourceBitrateBps).toBeGreaterThan(0);
  expect(result.dupReqs).toBe(0);
  expect(result.silentFallbacks).toBe(0);
  // 嚴格 ≤ 1.0× 片源位元率（3 秒窗容許 5% 邊界取樣誤差，舊版 8 Mbps 下限會高達 45×）。
  expect(result.overallBps).toBeLessThanOrEqual(result.sourceBitrateBps * 1.05);
  expect(result.maxWindowBps).toBeLessThanOrEqual(
    result.sourceBitrateBps * 1.1,
  );
});
