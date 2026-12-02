import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { expectPlaying, observePeers } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import {
  hostVideoParameters,
  liveVideoBps,
  ptTraffic,
  setRoomQuality,
  trackPtTraffic,
} from "./passthrough-traffic";
import { test } from "./room-pages";

// BUG-012（使用者決定 2026-12-02，passthrough.md §8）：房間畫質低於片源時絕不送原片。
// 第二層不能用就走第三層，位元率照房間設定，兩端顯示分得出情況的原因；
// 房間畫質是「原片」時照常原片直送。片源用 4K 測試片（3840×2160），房間畫質一律在 UI 明確設定。
// 原片流量從收看端加入前就逐則累計（peer 關掉也保留），依 config 對回層級。
// 試轉 1.2 倍的精確門檻由 manager.test.ts／transcode-store.test.ts 用可控時鐘守住，這裡只驗結果。

const ROOM_BITRATE = 8_000_000;
const ROOM_1080P = { height: "1080P", bitrate: "8 Mbps" };
const ROOM_ORIGINAL = { height: "原片", bitrate: "原片" };

async function pages(newRoomPage: () => Promise<Page>) {
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await trackPtTraffic(viewer);
  await enablePtDebug({ host, viewer });
  return { host, viewer };
}

/** 第三層進房：按「點擊開始觀看」，等 `srcObject` 有畫面。 */
async function joinLive(viewer: Page, invite: string) {
  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill("朋友甲");
  await submitJoin(
    viewer,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.srcObject instanceof MediaStream && v.videoHeight > 0,
          ),
      { timeout: 20_000 },
    )
    .toBe(true);
}

const videoHeight = (viewer: Page) =>
  viewer.locator("video").evaluate((v: HTMLVideoElement) => v.videoHeight);

/** 第三層：sender 上限精確等於房間畫質、收看端 ≤ 1080P 且持續有新影格，從頭到尾沒有任何 `pt-data`。 */
async function expectRoomQualityOnly(host: Page, viewer: Page) {
  await expect
    .poll(() => hostVideoParameters(host), { timeout: 15_000 })
    .toEqual([{ maxBitrate: ROOM_BITRATE, scaleResolutionDownBy: 2 }]);
  await expect.poll(() => videoHeight(viewer)).toBeLessThanOrEqual(1080);
  const videoBps = await liveVideoBps(viewer);
  const traffic = await ptTraffic(viewer);
  expect(traffic).toEqual({ passthrough: 0, transcode: 0, unknown: 0 });
  expect(videoBps).toBeGreaterThan(0);
  expect(videoBps).toBeLessThan(ROOM_BITRATE * 1.25);
}

test("房間畫質 1080P、第二層不可用（房主沒有 VideoEncoder）：即時轉播照房間位元率，沒有原片流量，雙端顯示原因", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const { host, viewer } = await pages(newRoomPage);
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  const invite = await hostRoom(host, "h264-2160p-aac", () =>
    setRoomQuality(host, ROOM_1080P),
  );
  await expect(host.getByTestId("passthrough-transcode-issue")).toContainText(
    "房主電腦的 H.264 編碼器無法使用",
  );
  await expect(host.getByTestId("passthrough-transcode-issue")).toContainText(
    "transcode-encoder",
  );
  await joinLive(viewer, invite);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（房主電腦的 H.264 編碼器無法使用）",
    { timeout: 15_000 },
  );
  await expect(host.getByTestId("passthrough-fallback-notice")).toContainText(
    "房主電腦的 H.264 編碼器無法使用",
  );
  await expectRoomQualityOnly(host, viewer);
});

test("房間畫質 1080P、試轉低於 1.2 倍速：即時轉播（轉碼試轉速度不足），不改送原片", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const { host, viewer } = await pages(newRoomPage);
  // 讓試轉「看起來」很慢而不真的等：暖機段之後每次 flush 把房主的 performance.now() 往後撥 5 秒。
  // 2 秒的時段量成 5 秒以上（≤ 0.4 倍），實際耗時不變，碰不到 15 秒的試轉逾時。
  await host.addInitScript(() => {
    let offset = 0;
    let flushes = 0;
    const now = performance.now.bind(performance);
    performance.now = () => now() + offset;
    const flush = VideoEncoder.prototype.flush;
    VideoEncoder.prototype.flush = function (this: VideoEncoder) {
      if (flushes++ > 0) offset += 5000;
      return flush.call(this);
    };
  });
  const invite = await hostRoom(host, "h264-2160p-aac", () =>
    setRoomQuality(host, ROOM_1080P),
  );
  await joinLive(viewer, invite);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（轉碼試轉速度不足）",
    { timeout: 30_000 },
  );
  const issue = host.getByTestId("passthrough-transcode-issue");
  await expect(issue).toContainText("transcode-trial-slow");
  await expect(issue).toContainText(/speed=0\.\d\dx/);
  await expectRoomQualityOnly(host, viewer);
});

test("房間畫質是「原片」：4K 片源照常走原片直送（2160P、有原片流量）", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const { host, viewer } = await pages(newRoomPage);
  // 每 2 秒一個關鍵影格：配速 ≤ 1.05 倍（BUG-006）時要靠未來入口開播，只有 0 秒一個入口的 4 秒片做不到。
  const invite = await hostRoom(host, "passthrough/h264-2160p-8s-aac", () =>
    setRoomQuality(host, ROOM_ORIGINAL),
  );
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expect.poll(() => videoHeight(viewer)).toBe(2160);
  await expect
    .poll(async () => (await ptTraffic(viewer)).passthrough)
    .toBeGreaterThan(0);
  const traffic = await ptTraffic(viewer);
  expect(traffic.transcode).toBe(0);
  expect(traffic.unknown).toBe(0);
  await expect(host.getByTestId("passthrough-transcode-issue")).toHaveCount(0);
});

test("直播中從「原片」降到 1080P：之後不再新增原片流量，收看端在第二或第三層持續有新影格", async ({
  newRoomPage,
}) => {
  test.setTimeout(150_000);
  const { host, viewer } = await pages(newRoomPage);
  const invite = await hostRoom(host, "passthrough/h264-2160p-8s-aac", () =>
    setRoomQuality(host, ROOM_ORIGINAL),
  );
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expect
    .poll(async () => (await ptTraffic(viewer)).passthrough)
    .toBeGreaterThan(0);

  await setRoomQuality(host, { height: "1080P", bitrate: "原片" });
  // 先短暫第三層（transcode-pending），試轉結束後到第二層（本機試轉夠快）或第三層。
  const tier = viewer.getByTestId("viewer-tier");
  await expect(tier).not.toHaveText("原片直送", { timeout: 15_000 });
  await expect(tier).toHaveText(/^(轉碼|即時轉播（(?!轉碼準備中).+）)$/, {
    timeout: 30_000,
  });
  await expect.poll(() => videoHeight(viewer)).toBeLessThanOrEqual(1080);
  await expectPlaying(viewer);
  // 已到最後一層且畫面在前進：此後原片位元組不得再增加（切換前在途的已收完）。
  const settled = await ptTraffic(viewer);
  expect(settled.passthrough).toBeGreaterThan(0);
  expect(settled.unknown).toBe(0);
  for (let i = 0; i < 4; i++) await expectPlaying(viewer);
  const after = await ptTraffic(viewer);
  expect(after.passthrough).toBe(settled.passthrough);
  expect(after.unknown).toBe(0);
  expect(await videoHeight(viewer)).toBeLessThanOrEqual(1080);
});
