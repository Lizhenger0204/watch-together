import { expect, type Page } from "@playwright/test";
import { observePeers } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

// ADR 0007 附錄 F §2：pt-ctl 不論何時斷掉（關閉，或開著但 5 秒沒有訊息），第三層都一定有畫面，
// 而且保留原本的 RTCPeerConnection。

declare global {
  interface Window {
    ptChannels: RTCDataChannel[];
  }
}

/** 收集收看端收到的 DataChannel（pt-ctl／pt-data）。 */
async function observeChannels(page: Page) {
  await page.addInitScript(() => {
    window.ptChannels = [];
    const Base = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Base {
      constructor(config?: RTCConfiguration) {
        super(config);
        this.addEventListener("datachannel", (e) =>
          window.ptChannels.push(e.channel),
        );
      }
    };
  });
}

async function openViewer(newRoomPage: () => Promise<Page>) {
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await observeChannels(viewer);
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host);
  return { host, viewer, invite };
}

/** 回到第三層：`srcObject` 有影像且畫面在前進，連線數沒變（同一條 PC）。 */
async function expectLivePicture(viewer: Page) {
  const video = viewer.locator("video");
  await expect
    .poll(
      () =>
        video.evaluate(
          (v: HTMLVideoElement) =>
            v.srcObject instanceof MediaStream && v.videoWidth > 0,
        ),
      {
        timeout: 15_000,
      },
    )
    .toBe(true);
  const t0 = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
      timeout: 10_000,
    })
    .toBeGreaterThan(t0);
  expect(await viewer.evaluate(() => window.observedPeers.length)).toBe(1);
}

const control = (viewer: Page, action: "close" | "mute") =>
  viewer.evaluate((how) => {
    const ctl = window.ptChannels.find((c) => c.label === "pt-ctl");
    if (!ctl) throw new Error("沒有 pt-ctl");
    if (how === "close") ctl.close();
    else {
      // 開著但沒有任何訊息：收看端不再送、也不再處理收到的訊息。
      ctl.send = () => {};
      ctl.onmessage = null;
    }
  }, action);

for (const action of ["close", "mute"] as const) {
  test(`正常播放中 pt-ctl ${action === "close" ? "關閉" : "5 秒沒有訊息"}：改回第三層並重新出現畫面`, async ({
    newRoomPage,
  }) => {
    test.setTimeout(90_000);
    const { viewer, invite } = await openViewer(newRoomPage);
    await joinAndWatch(viewer, invite, "朋友甲");
    await control(viewer, action);
    await expectLivePicture(viewer);
  });

  test(`首幅畫面前（還沒點擊開始觀看）pt-ctl ${action === "close" ? "關閉" : "5 秒沒有訊息"}：點擊後收到 RTP 並出現畫面`, async ({
    newRoomPage,
  }) => {
    test.setTimeout(90_000);
    const { viewer, invite } = await openViewer(newRoomPage);
    await joinAndWatch(viewer, invite, "朋友甲", { click: false });
    await control(viewer, action);
    await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
    await expectLivePicture(viewer);
  });
}
