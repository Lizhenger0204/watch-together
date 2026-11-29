import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { test } from "./room-pages";

// T-142（ADR 0007 第一層）：房主開「原片直送（實驗）」後，收看端用 MSE 播放原片，並對房主同步。
const FIXTURE = fileURLToPath(
  new URL("./fixtures/h264-gop2-30s-aac.mp4", import.meta.url),
);

async function hostRoom(host: Page) {
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByTestId("passthrough-switch").check();
  await host.getByLabel("選擇影片").setInputFiles(FIXTURE);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible();
  await expect(host.getByText("正在分析片源…")).toBeHidden();
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  await expect(
    host.getByRole("heading", {
      name: "直播中：h264-gop2-30s-aac",
      exact: true,
    }),
  ).toBeVisible();
  return code.innerText();
}

async function joinAndWatch(viewer: Page, invite: string, nickname: string) {
  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill(nickname);
  await submitJoin(
    viewer,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  const video = viewer.locator("video");
  // 原片直送：<video> 由 MSE 播放（blob: URL），不綁 srcObject。
  await expect
    .poll(
      () =>
        video.evaluate(
          (v: HTMLVideoElement) =>
            v.src.startsWith("blob:") && v.srcObject === null,
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await expect
    .poll(
      () =>
        video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0),
      { timeout: 20_000 },
    )
    .toBe(true);
}

/** 同一台機器：以 performance.timeOrigin + now() 對齊兩邊的取樣時刻，算收看端與房主的差（秒）。 */
async function drift(host: Page, viewer: Page) {
  const sample = (page: Page) =>
    page.locator("video").evaluate((v: HTMLVideoElement) => ({
      t: v.currentTime,
      at: performance.timeOrigin + performance.now(),
      playing: !v.paused,
      rate: v.playbackRate,
    }));
  const h = await sample(host);
  const v = await sample(viewer);
  const expected = h.t + (h.playing ? ((v.at - h.at) / 1000) * h.rate : 0);
  return Math.abs(v.t - expected);
}

async function expectSynced(host: Page, viewer: Page, timeout: number) {
  await expect
    .poll(() => drift(host, viewer), { timeout, intervals: [250] })
    .toBeLessThan(0.1);
}

test("原片直送：收看端以 MSE 播放並與房主同步，跳轉 5 秒內恢復，中途加入也同步", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, first, second] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([host, first, second].map(observePeers));
  // 失敗時方便判讀：輸出原片直送的診斷紀錄（不含 token、SDP、IP）。
  for (const [name, page] of [
    ["host", host],
    ["first", first],
    ["second", second],
  ] as const) {
    await page.addInitScript(() => {
      (globalThis as { __PT_DEBUG__?: boolean }).__PT_DEBUG__ = true;
    });
    page.on("console", (m) => {
      if (m.text().startsWith("[pt]")) console.log(name, m.text());
    });
  }
  const invite = await hostRoom(host);

  await test.step("第一位收看者：MSE 播放，與房主差 < 100 ms", async () => {
    await joinAndWatch(first, invite, "朋友甲");
    await expectSynced(host, first, 15_000);
  });

  await test.step("房主跳轉：5 秒內回到 100 ms 內", async () => {
    await host.locator("video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 20;
    });
    await expect
      .poll(
        () =>
          host.locator("video").evaluate((v: HTMLVideoElement) => v.seeking),
        { timeout: 5_000 },
      )
      .toBe(false);
    await expectSynced(host, first, 5_000);
  });

  await test.step("第二位收看者中途加入也同步", async () => {
    await host.locator("video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 8;
    });
    await joinAndWatch(second, invite, "朋友乙");
    await expectSynced(host, second, 15_000);
    await expectSynced(host, first, 5_000);
  });
});
