import { expect, type Page } from "@playwright/test";
import { expectPlaying, observePeers } from "./p2p-media";
import { hostRoom, joinAndWatch } from "./passthrough-room";
import {
  armQualityTraffic,
  expectNoOldConfigAfterQuality,
  hostVideoParameters,
  ptTraffic,
  setRoomQuality,
  trackPtTraffic,
} from "./passthrough-traffic";
import { observeVideoSegments, videoSegments } from "./passthrough-fps";
// T-154：40 秒 4K 片只有約 0.17 Mbps（試轉不碰片尾要 40 秒，1 MB 素材上限下位元率只能這麼低），
// 1080P「標準」第三層 = 技術下限 300 kbps（quality-levels.md §1；100 kbps 時畫面不動）。
const LIVE_1080P_STANDARD = 300_000;
import { test } from "./room-pages";

const INITIAL = { height: "原片", level: "高", fps: "原片" };
const DOWNGRADE_REASONS = new Set([
  "room-quality",
  "transcode-pending",
  "transcode-encoder",
  "transcode-decoder",
  "transcode-decoder-no-output",
  "transcode-decoder-incomplete",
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
    frames:
      v.getVideoPlaybackQuality().totalVideoFrames -
      v.getVideoPlaybackQuality().droppedVideoFrames,
    live: v.srcObject instanceof MediaStream,
  }));
}

// 4K 降解析度同時驗成功切層與強制保底，FPS 案例只動一條滑桿。
for (const scenario of [
  {
    name: "4K 轉碼調到 1080P（標準）",
    fpsOnly: false,
    disableEncoder: false,
    level: ["標準", "standard"],
  },
  {
    name: "4K 降到 1080P（標準，第三層）、編碼器不可用",
    fpsOnly: false,
    disableEncoder: true,
    level: ["標準", "standard"],
  },
  {
    name: "原片 60 FPS 只降到 24 FPS",
    fpsOnly: true,
    disableEncoder: false,
    level: null,
  },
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
        const hostEvent =
          /^\[pt\] (decoder-(?:no-output|incomplete) \d+ \d+ \d+|transcode issue [\w-]+)(?: |$)/.exec(
            message.text(),
          )?.[1];
        if (hostEvent) console.log(hostEvent);
      });
    }
    await observePeers(host);
    await Promise.all([
      trackPtTraffic(viewer),
      trackPtTraffic(
        host,
        "outgoing",
        scenario.level
          ? { height: 1080, level: scenario.level[1] }
          : { fps: 24 },
      ),
    ]);
    if (scenario.fpsOnly) await observeVideoSegments(viewer);
    const file = scenario.fpsOnly
      ? "h264-1080p60-36s-aac"
      : "h264-2160p-40s-aac";
    const invite = await hostRoom(host, {
      localPath: new URL(
        "./fixtures/passthrough/" + file + ".mp4",
        import.meta.url,
      ).pathname,
      quality: INITIAL,
    });
    await joinAndWatch(viewer, invite, "朋友甲");
    const tier = viewer.getByTestId("viewer-tier");
    await expect(tier).toHaveText("轉碼");
    await expect
      .poll(async () => (await videoSample(viewer)).height)
      .toBe(scenario.fpsOnly ? 1080 : 2160);
    await expectPlaying(viewer);
    await tier.screenshot({ path: info.outputPath("1-initial.png") });

    // 換畫質前暫停房主，使新轉碼能從同一播放位置完成定位。
    await host.getByRole("button", { name: "暫停", exact: true }).click();
    await armQualityTraffic(host);
    if (scenario.disableEncoder) {
      await host.evaluate(() => {
        delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
      });
    }
    await setRoomQuality(
      host,
      scenario.level
        ? { height: "1080P", level: scenario.level[0] }
        : { fps: "24 FPS" },
      async (panel) => {
        await panel.screenshot({ path: info.outputPath("2-room-quality.png") });
      },
    );
    const finalTier = scenario.disableEncoder
      ? "即時轉播（房主電腦的 H.264 編碼器無法使用）"
      : "轉碼";
    await expect(tier).toHaveText(finalTier, { timeout: 30_000 });
    await host.getByRole("button", { name: "播放", exact: true }).click();
    await expect
      .poll(() => videoSample(viewer))
      .toMatchObject({ height: 1080, live: scenario.disableEncoder });
    const before = await ptTraffic(viewer);
    expect(before.transcode).toBeGreaterThan(0);
    expect((await ptTraffic(host)).transcode).toBeGreaterThan(0);
    expect(before.unknown).toBe(0);
    await expectPlaying(viewer);

    const selectedTier = await tier.innerText();
    const sample = await videoSample(viewer);
    if (scenario.disableEncoder) {
      expect(reasons).toContain("room-quality");

      await expect(
        host.getByTestId("passthrough-fallback-notice"),
      ).toContainText(selectedTier.match(/（(.+)）/)?.[1] ?? selectedTier);
      await expect
        .poll(() => hostVideoParameters(host))
        .toEqual([
          {
            maxBitrate: LIVE_1080P_STANDARD,
            scaleResolutionDownBy: 2,
            maxFramerate: null,
          },
        ]);
    } else {
      await expect(tier).toHaveText("轉碼");
      expect((await ptTraffic(viewer)).transcode).toBeGreaterThan(0);
    }

    let after = sample;
    while (after.time < sample.time + 3) {
      await expectPlaying(viewer);
      after = await videoSample(viewer);
      expect(after.height).toBe(1080);
    }
    const fps = (after.frames - sample.frames) / (after.time - sample.time);
    if (scenario.fpsOnly) {
      expect(fps).toBeGreaterThanOrEqual(22);
      const segments = await videoSegments(viewer);
      expect(segments.length).toBeGreaterThanOrEqual(2);
      for (const { frames, ticks } of segments) {
        expect(frames * 90_000).toBeLessThanOrEqual(ticks * 24);
      }
    }
    expect(await ptTraffic(viewer)).toMatchObject({
      unknown: 0,
    });
    expect(reasons.filter((reason) => !DOWNGRADE_REASONS.has(reason))).toEqual(
      [],
    );
    await expectNoOldConfigAfterQuality(host);
    expect(errors).toBe(0);
    await expect(tier).toHaveText(selectedTier);
    await tier.screenshot({ path: info.outputPath("3-downgraded.png") });
    console.log(
      JSON.stringify({
        reasons,
        height: after.height,
        fps,
        bytes: before.transcode,
      }),
    );
  });
}
