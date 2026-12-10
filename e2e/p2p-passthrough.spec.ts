import { expect } from "@playwright/test";
import { observePeers } from "./p2p-media";
import {
  enablePtDebug,
  expectSynced,
  hostRoom,
  joinAndWatch,
} from "./passthrough-room";
import { test } from "./room-pages";

// T-142（ADR 0007 第一層）：房主開「原片直送（實驗）」後，收看端用 MSE 播放原片，並對房主同步。
test("P2P 轉碼：收看端以 MSE 播放並與房主同步，跳轉 5 秒內恢復，中途加入也同步", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, first, second] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([host, first, second].map(observePeers));
  await enablePtDebug({ host, first, second });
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
