import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { hostRoom, joinAndWatch } from "./passthrough-room";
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
const ROOM_1080P = { height: "1080P", level: "標準", fps: "30 FPS" };
const ROOM_ORIGINAL = { height: "原片", level: "原片", fps: "原片" };

async function pages(newRoomPage: () => Promise<Page>) {
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await trackPtTraffic(viewer);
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

/** 第三層：sender 上限精確等於房間畫質、收看端 1080P 且持續有新影格，從頭到尾沒有任何 `pt-data`。 */
async function expectRoomQualityOnly(host: Page, viewer: Page) {
  await expect
    .poll(() => hostVideoParameters(host), { timeout: 15_000 })
    .toEqual([
      { maxBitrate: ROOM_BITRATE, maxFramerate: 30, scaleResolutionDownBy: 2 },
    ]);
  await expect.poll(() => videoHeight(viewer)).toBe(1080);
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
  // 只注入試轉結果（0.4 倍速），不竄改全域時鐘：真的轉碼照常跑，其他計時（播放中監控、逾時）不受影響。
  // 改寫開發伺服器送出的 transcode-store.ts 裡 trial() 的回傳式；原始碼改了就讓測試明確失敗。
  let patched = false;
  await host.route(
    "**/src/features/passthrough/transcode/transcode-store.ts*",
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const trial =
        /return elapsed > 0 \? media \/ \(elapsed \/ (?:1000|1e3)\) : Infinity;/;
      patched ||= trial.test(body);
      await route.fulfill({
        response,
        body: body.replace(trial, "return 0.4;"),
      });
    },
  );
  const invite = await hostRoom(host, "h264-2160p-aac", () =>
    setRoomQuality(host, ROOM_1080P),
  );
  expect(patched, "transcode-store.ts 的 trial() 回傳式已改寫").toBe(true);
  await joinLive(viewer, invite);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（轉碼試轉速度不足）",
    { timeout: 30_000 },
  );
  const issue = host.getByTestId("passthrough-transcode-issue");
  await expect(issue).toContainText("transcode-trial-slow");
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
