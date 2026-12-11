import { expect, type Page } from "@playwright/test";
import { expectPlaying, observePeers } from "./p2p-media";
import { expectSynced, hostRoom, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

declare global {
  interface Window {
    stallFirstViewer: boolean;
  }
}

async function stallOneAssociation(host: Page) {
  await host.addInitScript(() => {
    const createDataChannel = RTCPeerConnection.prototype.createDataChannel;
    const readBuffered = Object.getOwnPropertyDescriptor(
      RTCDataChannel.prototype,
      "bufferedAmount",
    )!.get!;
    const selected = new Set<RTCPeerConnection>();
    let stalled = false;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const channel = createDataChannel.call(this, label, options);
      if (label === "pt-ctl" && selected.size === 0) selected.add(this);
      if (!selected.has(this)) return channel;
      const send = channel.send.bind(channel) as (message: unknown) => void;
      channel.send = (message: unknown) => {
        if (!stalled) send(message);
      };
      Object.defineProperty(channel, "bufferedAmount", {
        get: () => {
          if (label === "pt-data" && window.stallFirstViewer) stalled = true;
          return stalled ? 320 * 1024 : readBuffered.call(channel);
        },
      });
      return channel;
    };
  });
}

test("一位收看者的兩條 SCTP 頻道停住，重連後續播轉碼，其他人維持原連線", async ({
  newRoomPage,
}, info) => {
  const [host, first, other] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([first, other].map(observePeers));
  await stallOneAssociation(host);
  const errors: string[] = [];
  for (const page of [host, first, other]) {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
  }
  const invite = await hostRoom(host);
  await expect(host.getByText("原片直送（實驗）")).toHaveCount(0);
  await expect(host.getByTestId("swarm-switch")).toBeVisible();
  await joinAndWatch(first, invite, "朋友甲");
  await joinAndWatch(other, invite, "朋友乙");
  await expectSynced(host, first, 10_000);
  await expectSynced(host, other, 10_000);
  await host.screenshot({ path: info.outputPath("settings.png") });

  await host.evaluate(() => {
    window.stallFirstViewer = true;
    document.querySelector("video")!.currentTime = 24;
  });
  await expect
    .poll(() => first.evaluate(() => window.observedPeers.length))
    .toBe(2);
  await expectPlaying(first);
  await expectSynced(host, first, 12_000);
  await expectSynced(host, other, 12_000);
  await expect(first.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expect(other.getByTestId("viewer-tier")).toHaveText("轉碼");
  expect(await other.evaluate(() => window.observedPeers.length)).toBe(1);
  expect(errors).toEqual([]);
  await first.screenshot({ path: info.outputPath("resumed.png") });
});

const file = process.env.BUG010_4K_FILE;

test("4K 超高畫質轉碼，四位收看者同時快補並持續播放", async ({
  newRoomPage,
}) => {
  test.skip(!file, "以 BUG010_4K_FILE 指定 4K 高位元率 H.264＋AAC 測試片");
  test.setTimeout(120_000);
  const host = await newRoomPage();
  const viewers = await Promise.all(
    Array.from({ length: 4 }, () => newRoomPage()),
  );
  await Promise.all(viewers.map(observePeers));
  const invite = await hostRoom(
    host,
    {
      localPath: file!,
      quality: { height: "2160P", level: "超高畫質", fps: "原片" },
      startPaused: true,
    },
    async () => {
      await host.getByTestId("passthrough-upload").selectOption("500");
    },
  );
  await Promise.all(
    viewers.map(async (page, i) => {
      await joinAndWatch(page, invite, "朋友" + i, { click: false });
      await page.getByRole("button", { name: /點擊開始觀看/ }).click();
      await expect(page.getByTestId("viewer-tier")).toHaveText("轉碼");
      await expect
        .poll(
          () =>
            page
              .locator("video")
              .evaluate((video: HTMLVideoElement) =>
                video.buffered.length > 0 ? video.buffered.end(0) : 0,
              ),
          { timeout: 35_000 },
        )
        .toBeGreaterThan(5);
    }),
  );
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await Promise.all(
    viewers.map(async (page) => {
      await expect
        .poll(() =>
          page.locator("video").evaluate((video: HTMLVideoElement) => ({
            height: video.videoHeight,
            playing: !video.paused && video.currentTime > 5,
          })),
        )
        .toEqual({ height: 2160, playing: true });
      await expectSynced(host, page, 10_000);
      await expect(page.getByTestId("viewer-tier")).toHaveText("轉碼");
    }),
  );
});
