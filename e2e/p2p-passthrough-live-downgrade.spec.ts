import { expect, type Page } from "@playwright/test";
import { expectPlaying, observePeers } from "./p2p-media";
import { hostRoom, joinAndWatch } from "./passthrough-room";
import {
  hostVideoParameters,
  originalBytesSentAfterSwitch,
  ptTraffic,
  setRoomQuality,
  trackPtTraffic,
} from "./passthrough-traffic";
import { test } from "./room-pages";

const ORIGINAL = { height: "原片", bitrate: "原片", fps: "原片" };
const TRANSCODE_REASONS = new Set([
  "transcode-pending",
  "transcode-encoder",
  "transcode-decoder",
  "transcode-error",
  "transcode-timeout",
  "transcode-trial-slow",
  "transcode-slow",
  "transcode-unavailable",
]);

function videoSample(viewer: Page) {
  return viewer.locator("video").evaluate((v: HTMLVideoElement) => ({
    height: v.videoHeight,
    time: v.currentTime,
    frames: v.getVideoPlaybackQuality().totalVideoFrames,
    live: v.srcObject instanceof MediaStream,
  }));
}

// 4K 降解析度同時驗成功切層與強制保底，FPS 案例只動一條滑桿。
for (const scenario of [
  { name: "4K 降到 1080P／8 Mbps", fpsOnly: false, disableEncoder: false },
  {
    name: "4K 降到 1080P／8 Mbps、編碼器不可用",
    fpsOnly: false,
    disableEncoder: true,
  },
  { name: "原片 60 FPS 只降到 24 FPS", fpsOnly: true, disableEncoder: false },
]) {
  test(`BUG-012 直播中：${scenario.name}`, async ({ newRoomPage }, info) => {
    test.setTimeout(90_000);
    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    const reasons: string[] = [];
    let errors = 0;
    for (const page of [host, viewer]) {
      await page.addInitScript(() =>
        Object.assign(globalThis, { __PT_DEBUG__: true }),
      );
      page.on("pageerror", () => errors++);
      page.on("console", (message) => {
        if (message.type() === "error") errors++;
        const reason = /^\[pt\] viewer live ([\w-]+)$/.exec(
          message.text(),
        )?.[1];
        if (reason) reasons.push(reason);
      });
    }
    await observePeers(host);
    await Promise.all([
      trackPtTraffic(viewer),
      trackPtTraffic(host, "outgoing"),
    ]);
    if (scenario.disableEncoder) {
      await host.addInitScript(() => {
        delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
      });
    }
    const invite = await hostRoom(
      host,
      scenario.fpsOnly
        ? "passthrough/h264-1080p60-36s-aac"
        : "passthrough/h264-2160p-40s-aac",
      () => setRoomQuality(host, ORIGINAL),
    );
    await joinAndWatch(viewer, invite, "朋友甲");
    const tier = viewer.getByTestId("viewer-tier");
    await expect(tier).toHaveText("原片直送");
    await expect
      .poll(async () => (await videoSample(viewer)).height)
      .toBe(scenario.fpsOnly ? 1080 : 2160);
    await expectPlaying(viewer);
    await tier.screenshot({ path: info.outputPath("1-original.png") });

    await setRoomQuality(
      host,
      scenario.fpsOnly
        ? { fps: "24 FPS" }
        : { height: "1080P", bitrate: "8 Mbps" },
      async (panel) => {
        await panel.screenshot({ path: info.outputPath("2-room-quality.png") });
      },
    );
    const finalTier = scenario.disableEncoder
      ? "即時轉播（房主電腦的 H.264 編碼器無法使用）"
      : /^(轉碼|即時轉播（(?!轉碼準備中).+）)$/;
    await expect(tier).toHaveText(finalTier, { timeout: 30_000 });
    await expect
      .poll(() => videoSample(viewer))
      .toMatchObject({ height: 1080 });
    const before = await ptTraffic(viewer);
    expect(before.passthrough).toBeGreaterThan(0);
    expect((await ptTraffic(host)).passthrough).toBeGreaterThan(0);
    expect(before.unknown).toBe(0);
    await expectPlaying(viewer);

    const selectedTier = await tier.innerText();
    const sample = await videoSample(viewer);
    if (sample.live) {
      await expect(
        host.getByTestId("passthrough-fallback-notice"),
      ).toContainText(selectedTier.match(/（(.+)）/)?.[1] ?? selectedTier);
      await expect
        .poll(() => hostVideoParameters(host))
        .toEqual([
          {
            maxBitrate: scenario.fpsOnly ? expect.any(Number) : 8_000_000,
            scaleResolutionDownBy: scenario.fpsOnly ? 1 : 2,
            maxFramerate: scenario.fpsOnly ? 24 : null,
          },
        ]);
    } else {
      await expect(tier).toHaveText("轉碼");
      expect((await ptTraffic(viewer)).transcode).toBeGreaterThan(0);
    }

    let after = sample;
    while (after.time < sample.time + 2) {
      await expectPlaying(viewer);
      after = await videoSample(viewer);
      expect(after.height).toBe(1080);
    }
    const fps = (after.frames - sample.frames) / (after.time - sample.time);
    if (scenario.fpsOnly) {
      expect(fps).toBeGreaterThan(0);
      expect(fps).toBeLessThanOrEqual(26);
    }
    expect(await ptTraffic(viewer)).toMatchObject({
      passthrough: before.passthrough,
      unknown: 0,
    });
    expect(reasons.filter((reason) => !TRANSCODE_REASONS.has(reason))).toEqual(
      [],
    );
    expect(await originalBytesSentAfterSwitch(host)).toBe(0);
    expect(errors).toBe(0);
    await expect(tier).toHaveText(selectedTier);
    await tier.screenshot({ path: info.outputPath("3-downgraded.png") });
    console.log(
      JSON.stringify({
        reasons,
        height: after.height,
        fps,
        originalBytes: before.passthrough,
      }),
    );
  });
}
