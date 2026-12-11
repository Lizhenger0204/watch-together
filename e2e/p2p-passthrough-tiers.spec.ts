import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import {
  enablePtDebug,
  expectSynced,
  hostRoom,
  joinAndWatch,
} from "./passthrough-room";
import { test } from "./room-pages";

// T-143（ADR 0007 D8、附錄 C §5、附錄 I）：選層、層級轉給房主、落後 > 5 秒全房等待。

declare global {
  interface Window {
    ptBlockRequests: boolean;
  }
}

/** 收看端：讓 `MediaSource.isTypeSupported` 對指定 codec 回 false（模擬解不了原片）。 */
async function refuseCodec(page: Page, prefix: string) {
  await page.addInitScript((p) => {
    const original = MediaSource.isTypeSupported.bind(MediaSource);
    MediaSource.isTypeSupported = (type: string) =>
      type.includes(p) ? false : original(type);
  }, prefix);
}

/** 收看端：可以暫時擋下 pt-ctl 上的 `req`（模擬收不到資料、落後越來越多）。 */
async function blockableRequests(page: Page) {
  await page.addInitScript(() => {
    window.ptBlockRequests = false;
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (
      this: RTCDataChannel,
      data: unknown,
    ) {
      if (
        window.ptBlockRequests &&
        this.label === "pt-ctl" &&
        typeof data === "string" &&
        data.includes('"type":"req"')
      )
        return;
      return send.call(this, data as never);
    } as typeof RTCDataChannel.prototype.send;
  });
}

const hostVideo = (host: Page) => host.locator("video");

test("收看端無法播放 H.264 的 MSE 影像時改即時轉播，房主成員列表看得到層級", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, ok, refuse] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([host, ok, refuse].map(observePeers));
  await refuseCodec(refuse, "avc1");
  await enablePtDebug({ host, ok, refuse });
  const invite = await hostRoom(host);
  await joinAndWatch(ok, invite, "朋友甲");
  await refuse.goto("/");
  const join = refuse
    .locator("form")
    .filter({ has: refuse.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill("朋友乙");
  await submitJoin(
    refuse,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  await refuse.getByRole("button", { name: /點擊開始觀看/ }).click();
  const video = refuse.locator("video");
  await expect
    .poll(
      () =>
        video.evaluate(
          (v: HTMLVideoElement) =>
            v.srcObject instanceof MediaStream && v.videoWidth > 0,
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
  await expect(host.getByText(/轉碼・/)).toBeVisible({ timeout: 15_000 });
  await expect(host.getByText(/即時轉播/).first()).toBeVisible();
});

async function startWaiting(host: Page, slow: Page, other?: Page) {
  await Promise.all([host, slow].map(observePeers));
  await blockableRequests(slow);
  await enablePtDebug({ host, slow });
  const invite = await hostRoom(host);
  await joinAndWatch(slow, invite, "朋友甲");
  await expectSynced(host, slow, 15_000);

  // 每次使用新房，跳到尚未緩衝的位置。封鎖已經附加的資料無法製造落後。
  await slow.evaluate(() => (window.ptBlockRequests = true));
  await hostVideo(host).evaluate((v: HTMLVideoElement) => {
    v.currentTime = 22;
  });
  await expect(host.getByText("等待 朋友甲 緩衝中…")).toBeVisible({
    timeout: 15_000,
  });
  await expect(hostVideo(host)).toHaveJSProperty("paused", true);
  await expect(slow.getByText("緩衝中，其他人正在等你")).toBeVisible();
  if (other) {
    await joinAndWatch(other, invite, "朋友乙", { click: false });
    await other.getByRole("button", { name: /點擊開始觀看/ }).click();
    await expect(other.getByText("等待其他人緩衝")).toBeVisible();
  }
}

test("落後超過 5 秒時暫停全房，緩衝好後一起繼續", async ({ newRoomPage }) => {
  test.setTimeout(90_000);
  const [host, slow, other] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await startWaiting(host, slow, other);
  await slow.evaluate(() => (window.ptBlockRequests = false));
  await expect(host.getByText("等待 朋友甲 緩衝中…")).toBeHidden({
    timeout: 15_000,
  });
  await expect(hostVideo(host)).toHaveJSProperty("paused", false);
  await expectSynced(host, slow, 10_000);
});

test("全房等待時，房主可略過並立即繼續播放", async ({ newRoomPage }) => {
  test.setTimeout(90_000);
  const [host, slow] = await Promise.all([newRoomPage(), newRoomPage()]);
  await startWaiting(host, slow);
  await host.getByRole("button", { name: "略過並繼續" }).click();
  await expect(host.getByText("等待 朋友甲 緩衝中…")).toBeHidden({
    timeout: 2_000,
  });
  await expect(hostVideo(host)).toHaveJSProperty("paused", false);
});

test("全房等待逾時只把落後的人移出名單並繼續播放，不降到即時轉播（T-154）", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, slow] = await Promise.all([newRoomPage(), newRoomPage()]);
  await startWaiting(host, slow);
  // 15 秒仍沒準備好：移出名單、名單空了就繼續播放（附錄 I §5）。
  await expect(host.getByText("等待 朋友甲 緩衝中…")).toBeHidden({
    timeout: 18_000,
  });
  await expect(hostVideo(host)).toHaveJSProperty("paused", false);
  await expect(slow.getByText("緩衝中，其他人正在等你")).toBeHidden();
  // 沒有被降層：仍是第二層轉碼，資料恢復後自己追上並以 MSE 播放。
  await expect(slow.getByTestId("viewer-tier")).toHaveText("轉碼");
  await slow.evaluate(() => (window.ptBlockRequests = false));
  await expectSynced(host, slow, 20_000);
  await expect(slow.getByTestId("viewer-tier")).toHaveText("轉碼");
  expect(
    await slow
      .locator("video")
      .evaluate((video: HTMLVideoElement) => video.srcObject === null),
  ).toBe(true);
});
