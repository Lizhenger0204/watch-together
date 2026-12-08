import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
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

/** 房間畫質等級從標準調到超高畫質（測試片 180P 屬 ≤ 720P 級距，第三層對應 10 Mbps，高於中繼上限 8 Mbps）。 */
async function roomLevelUltra(host: Page) {
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  const level = panel.getByLabel("畫質等級");
  await level.press("ArrowRight"); // 高
  await level.press("ArrowRight"); // 超高畫質
  await expect(level).toHaveAttribute("aria-valuetext", "超高畫質");
  await host.keyboard.press("Escape");
}

const HINT = "你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為";

/** 房間畫質等級設為「原片」：開關開啟時全房走第一層，經 TURN 的人個別降到第二層（退路目標，上限 8 Mbps）。 */
async function roomLevelSource(host: Page) {
  await setRoomQuality(host, { level: "原片" });
}

/** 收看端加入後點開始；確認走第三層 RTP、雙端顯示「中繼・即時轉播」與 8 Mbps 上限（房間原本是 `roomBps`）。 */
async function expectRelayLive(
  host: Page,
  viewer: Page,
  invite: string,
  { height = "180P", roomBps = 10_000_000 } = {},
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
    `${HINT} ${height}・8 Mbps（即時轉播）。`,
  );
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

test("經 TURN 改第二層：房主看到「中繼・轉碼」，收看端看到轉碼畫質提示", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await Promise.all([host, viewer].map(pretendRelay));
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host, undefined, () => roomLevelSource(host));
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
  const invite = await hostRoom(host, undefined, () => roomLevelUltra(host));
  await expectRelayLive(host, viewer, invite);
});

test("經 TURN 且全房第二層預估超過 8 Mbps：該收看者改第三層（passthrough.md §9）", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await Promise.all([host, viewer].map(pretendRelay));
  await recordBitrates(host);
  await enablePtDebug({ host, viewer });
  // 4K 片源、房間 1080P 超高畫質 ⇒ 解析度低於原片，全房第二層；預估取 max(參考 20 Mbps, 試轉實測) > 8 Mbps，
  // 經 TURN 的人不能收，改第三層（1080P、壓到 8 Mbps）。
  const invite = await hostRoom(host, "h264-2160p-aac", () =>
    setRoomQuality(host, { height: "1080P", level: "超高畫質" }),
  );
  await expectRelayLive(host, viewer, invite, {
    height: "1080P",
    roomBps: 20_000_000,
  });
});
