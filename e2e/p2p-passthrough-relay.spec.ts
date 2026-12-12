import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { liveLevelCap, MOVIE_2160P_HI_BPS } from "./p2p-room";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// T-148（ADR 0007 附錄 H）：經 TURN 時房主成員列表「中繼・… {解析度}」、收看端提示、第三層 8 Mbps 上限。
// 單機沒有 TURN：兩邊都讓 getSelectedCandidatePair() 回報本地端為 relay（判定只讀 candidate 的 type）。

declare global {
  interface Window {
    videoMaxBitrates: number[];
  }
}

async function pretendRelay(page: Page) {
  await page.addInitScript(() => {
    const original = RTCIceTransport.prototype.getSelectedCandidatePair;
    RTCIceTransport.prototype.getSelectedCandidatePair = function (
      this: RTCIceTransport,
    ) {
      const pair = original.call(this);
      if (!pair?.local || !pair.remote) return pair;
      return {
        local: { type: "relay" },
        remote: { type: pair.remote.type },
      } as unknown as RTCIceCandidatePair;
    };
  });
}

/** 房主：記下每次 setParameters 的影像 maxBitrate（音訊 128 kbps 不記）。 */
async function recordBitrates(page: Page) {
  await page.addInitScript(() => {
    window.videoMaxBitrates = [];
    const original = RTCRtpSender.prototype.setParameters;
    RTCRtpSender.prototype.setParameters = function (
      this: RTCRtpSender,
      parameters: RTCRtpSendParameters,
      ...rest: unknown[]
    ) {
      if (this.track?.kind !== "audio") {
        const bps = parameters.encodings[0]?.maxBitrate;
        if (bps && bps > 1_000_000) window.videoMaxBitrates.push(bps);
      }
      return original.call(this, parameters, ...(rest as []));
    } as typeof RTCRtpSender.prototype.setParameters;
  });
}

/**
 * 房主的第二層實測影像位元率固定為 `bps`（T-154 起測試片的等級上限很低，靠注入才能讓預估超過 8 Mbps）。
 * 保留真的轉碼、WebRTC 與 MSE，只改 `TranscodeStore.measuredVideoBitrate`。
 */
async function fixMeasuredRate(host: Page, bps: number) {
  await host.route(
    "**/src/features/passthrough/transcode/transcode-store.ts",
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const marker = "export class TranscodeStore";
      expect(body).toContain(marker);
      await route.fulfill({
        response,
        body:
          body.replace(marker, "class TranscodeStore") +
          `
export { TranscodeStore };
Object.defineProperty(TranscodeStore.prototype, "measuredVideoBitrate", {
  get() { return ${bps}; },
});
`,
      });
    },
  );
}

const HINT = "你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為";

/**
 * 收看端加入後點開始；確認走第三層 RTP、雙端顯示「中繼・即時轉播」與「上限 8 Mbps」提示。
 * `roomBps` 不為 null 時再確認房間畫質原本是 `roomBps`、經 TURN 後第三層壓到 8 Mbps。
 */
async function expectRelayLive(
  host: Page,
  viewer: Page,
  invite: string,
  {
    height = "180P",
    roomBps = null,
  }: { height?: string; roomBps?: number | null } = {},
) {
  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill("朋友乙");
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
  await expect(host.getByText(`中繼・即時轉播 ${height}`)).toBeVisible({
    timeout: 15_000,
  });
  await expect(viewer.getByTestId("relay-hint")).toHaveText(
    `${HINT} ${height}・上限 8 Mbps（即時轉播）。`,
  );
  if (roomBps === null) return;
  // 房間畫質先照常套用，判定經 TURN 後第三層壓到 8 Mbps。
  await expect
    .poll(() => host.evaluate(() => window.videoMaxBitrates.at(-1)))
    .toBe(8_000_000);
  expect(
    await host.evaluate(
      (bps) => window.videoMaxBitrates.includes(bps),
      roomBps,
    ),
  ).toBe(true);
}

test("經 TURN 且第二層低於 8 Mbps：房主看到「中繼・轉碼」，收看端看到轉碼畫質提示", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await Promise.all([host, viewer].map(pretendRelay));
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host);
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(host.getByText("中繼・轉碼 180P")).toBeVisible({
    timeout: 15_000,
  });
  await expect(viewer.getByTestId("relay-hint")).toHaveText(
    new RegExp(`^${HINT} 180P・[\\d.]+ Mbps（轉碼）。$`),
  );
});

test("經 TURN 且第二層不可用：第三層壓到 8 Mbps，房主看到「中繼・即時轉播」，收看端看到即時轉播提示", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await Promise.all([host, viewer].map(pretendRelay));
  await recordBitrates(host);
  // 房主沒有 WebCodecs 編碼器 ⇒ 第二層不可用。
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await enablePtDebug({ host, viewer });
  // 高位元率 4K 測試片約 21.9 Mbps：2160P 超高畫質 = 原片 × 80% − 128 kbps ≈ 17.4 Mbps（T-154 方案 B，
  // quality-levels.md §1），高於中繼上限 8 Mbps。
  const invite = await hostRoom(host, "h264-2160p-hi-aac", () =>
    setRoomQuality(host, { height: "2160P", level: "超高畫質" }),
  );
  await expectRelayLive(host, viewer, invite, {
    height: "2160P",
    roomBps: liveLevelCap(MOVIE_2160P_HI_BPS, 0.8),
  });
});

test("經 TURN 且全房第二層預估超過 8 Mbps：該收看者改第三層（passthrough.md §9）", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await Promise.all([host, viewer].map(pretendRelay));
  await fixMeasuredRate(host, 9_000_000);
  await enablePtDebug({ host, viewer });
  // 第二層試轉實測 9 Mbps ⇒ 預估取 max(等級上限, 實測) = 9 Mbps > 8 Mbps，經 TURN 的人不能收，改第三層。
  const invite = await hostRoom(host, undefined, () =>
    setRoomQuality(host, { level: "超高畫質" }),
  );
  await expectRelayLive(host, viewer, invite);
  await expect(
    host.getByText("中繼・即時轉播 180P（經中繼伺服器連線）"),
  ).toBeVisible();
});
