import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

// BUG-012（使用者決定 2026-12-02，passthrough.md §8）：房間畫質低於片源時絕不送原片。
// 第二層不能用就走第三層，位元率照房間設定，兩端顯示分得出情況的原因；
// 房間畫質是「原片」時照常原片直送。片源用 4K 測試片（3840×2160），房間預設 1080P／8 Mbps。

const ROOM_BITRATE = 8_000_000;

/** 收看端累計收到的 `pt-data` 位元組與影像 RTP 位元組。 */
function viewerBytes(viewer: Page) {
  return viewer.evaluate(async () => {
    let ptData = 0;
    let video = 0;
    for (const pc of window.observedPeers) {
      if (pc.connectionState === "closed") continue;
      const report = await pc.getStats();
      for (const s of report.values()) {
        if (s.type === "data-channel" && s.label === "pt-data")
          ptData += Number(s.bytesReceived ?? 0);
        if (s.type === "inbound-rtp" && s.kind === "video")
          video += Number(s.bytesReceived ?? 0);
      }
    }
    return { ptData, video, at: performance.now() };
  });
}

/** 房主每條連線的 video sender 參數（第三層的位元率與縮放）。 */
function hostVideoParameters(host: Page) {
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

/** 第三層：送出量照房間畫質、沒有任何 `pt-data` 原片流量。 */
async function expectRoomQualityOnly(host: Page, viewer: Page) {
  await expect
    .poll(() => hostVideoParameters(host), { timeout: 15_000 })
    .toEqual([{ maxBitrate: ROOM_BITRATE, scaleResolutionDownBy: 2 }]);
  await expect
    .poll(() =>
      viewer.locator("video").evaluate((v: HTMLVideoElement) => v.videoHeight),
    )
    .toBeLessThanOrEqual(1080);
  const before = await viewerBytes(viewer);
  await viewer.waitForTimeout(6_000);
  const after = await viewerBytes(viewer);
  const seconds = (after.at - before.at) / 1000;
  const videoBps = ((after.video - before.video) * 8) / seconds;
  console.log(
    JSON.stringify({ videoBps: Math.round(videoBps), ptData: after.ptData }),
  );
  expect(after.ptData).toBe(0);
  expect(videoBps).toBeGreaterThan(0);
  expect(videoBps).toBeLessThan(ROOM_BITRATE * 1.25);
}

test("房間畫質 1080P、第二層不可用（房主沒有 VideoEncoder）：即時轉播照房間位元率，沒有原片流量，雙端顯示原因", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host, "h264-2160p-aac");
  await expect(host.getByTestId("passthrough-transcode-issue")).toContainText(
    "房主電腦的 H.264 編碼器無法使用",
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
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  // 房主端每次 flush（每個時段一次）多等 3 秒：2 秒的時段要 3 秒以上，試轉一定低於 1.2 倍速。
  await host.addInitScript(() => {
    const flush = VideoEncoder.prototype.flush;
    VideoEncoder.prototype.flush = async function (this: VideoEncoder) {
      await new Promise((r) => setTimeout(r, 3000));
      return flush.call(this);
    };
  });
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host, "h264-2160p-aac");
  await joinLive(viewer, invite);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（轉碼試轉速度不足）",
    { timeout: 30_000 },
  );
  await expect(host.getByTestId("passthrough-transcode-issue")).toContainText(
    "transcode-trial-slow",
  );
  await expect(host.getByTestId("passthrough-transcode-issue")).toContainText(
    /speed=\d/,
  );
  await expectRoomQualityOnly(host, viewer);
});

test("房間畫質是「原片」：4K 片源照常走原片直送（2160P、有 pt-data 流量）", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });
  // 每 2 秒一個關鍵影格：配速 ≤ 1.05 倍（BUG-006）時要靠未來入口開播，只有 0 秒一個入口的 4 秒片做不到。
  const invite = await hostRoom(
    host,
    "passthrough/h264-2160p-8s-aac",
    async () => {
      await host.getByRole("button", { name: /^畫質/ }).click();
      const panel = host.getByRole("dialog", { name: "畫質" });
      await panel.getByLabel("解析度").press("End");
      await panel.getByLabel("位元率").press("End");
      await expect(panel.getByLabel("解析度")).toHaveAttribute(
        "aria-valuetext",
        /^原片/,
      );
      await expect(panel.getByLabel("位元率")).toHaveAttribute(
        "aria-valuetext",
        /^原片/,
      );
      await host.keyboard.press("Escape");
    },
  );
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expect
    .poll(() =>
      viewer.locator("video").evaluate((v: HTMLVideoElement) => v.videoHeight),
    )
    .toBe(2160);
  await expect
    .poll(async () => (await viewerBytes(viewer)).ptData)
    .toBeGreaterThan(0);
  await expect(host.getByTestId("passthrough-transcode-issue")).toHaveCount(0);
});
