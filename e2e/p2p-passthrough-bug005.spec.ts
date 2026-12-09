import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { enablePtDebug, expectSynced, joinAndWatch } from "./passthrough-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// BUG-005 綜合真 Chrome E2E（全部使用 e2e/fixtures/ 內建素材，不需要本機安裝 ffmpeg）：
// 1. Open-GOP HEVC（帶 RASL 的 CRA）MKV：第一層播放、跳轉 CRA 與中途加入皆同步。
// 2. 影音起訖容忍度 1 秒：晚 50 ms 與短 50 ms 自動裁齊走原片直送；超過 1 秒停用並雙端顯示原因。
// 3. 落第三層雙端顯示原因，換片後同一連線自動恢復原片直送，且重新整理保留上傳頻寬設定。

const fixture = (rel: string) =>
  fileURLToPath(new URL(`./fixtures/${rel}`, import.meta.url));

const hevcOpenGopMkv = fixture("passthrough/hevc-open-gop-8s.mkv");
const audioLate50msMp4 = fixture("passthrough/hevc-audio-late-50ms.mp4");
const audioShort50msMp4 = fixture("passthrough/hevc-audio-short-50ms.mp4");
const audioShort2sMp4 = fixture("passthrough/hevc-audio-short-2s.mp4");
const h264Mp4 = fixture("h264-gop2-30s-aac.mp4");

/** 收看端：讓 `MediaSource.isTypeSupported` 對指定 codec 回 false（模擬解不了原片）。 */
async function refuseCodec(page: Page, prefix: string) {
  await page.addInitScript((p) => {
    const original = MediaSource.isTypeSupported.bind(MediaSource);
    MediaSource.isTypeSupported = (type: string) =>
      type.includes(p) ? false : original(type);
  }, prefix);
}

async function startHostWithFile(
  host: Page,
  filePath: string,
  opts?: { uploadMbps?: string },
) {
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByTestId("passthrough-switch").check();
  if (opts?.uploadMbps)
    await host.getByTestId("passthrough-upload").selectOption(opts.uploadMbps);
  // 只有畫質等級「原片」才送原片（使用者 2026-12-09 決定）。
  await setRoomQuality(host, { level: "原片" });
  await host.getByLabel("選擇影片").setInputFiles(filePath);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden();
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  return code.innerText();
}

async function joinViewer(viewer: Page, invite: string, nickname: string) {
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
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
}

test("Open-GOP HEVC（帶 RASL 的 CRA）MKV：原片直送播放、跳轉 CRA 與中途加入皆同步", async ({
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
  const invite = await startHostWithFile(host, hevcOpenGopMkv);

  await joinAndWatch(first, invite, "朋友甲");
  await expect(first.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, first, 15_000);

  // 跳轉到第 4.5 秒（跨過 2s 與 4s 兩個帶 RASL 的 CRA 入口）：8 秒內恢復同步。
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.currentTime = 4.5;
  });
  await expectSynced(host, first, 8_000);
  await expect(first.getByTestId("viewer-tier")).toHaveText("原片直送");

  // 第二位收看者於第 2.5 秒中途加入（從 2s CRA 入口起播）：MSE 同步且維持第一層。
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.currentTime = 2.5;
  });
  await joinAndWatch(second, invite, "朋友乙");
  await expect(second.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, second, 15_000);
});

test("影音起訖差距 ≤ 1 秒（晚 50 ms、短 50 ms）走原片直送；超過 1 秒停用並雙端顯示原因", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });

  // 1. 音訊晚 50 ms 開始 → 自動裁齊走原片直送。
  const invite = await startHostWithFile(host, audioLate50msMp4);
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, viewer, 15_000);

  // 2. 換片：音訊早 50 ms 結束 → 自動裁齊維持原片直送。
  await host.getByLabel("選擇影片").setInputFiles(audioShort50msMp4);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden({ timeout: 15_000 });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 15_000,
  });
  await expectSynced(host, viewer, 15_000);

  // 3. 換片：音訊早 2 秒結束（超過 1 秒）→ 停用原片直送，雙端顯示可讀原因。
  await host.getByLabel("選擇影片").setInputFiles(audioShort2sMp4);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    host.getByText(
      /這個片源無法使用原片直送／轉碼（影音長度或起點差距超過 1 秒）/,
    ),
  ).toBeVisible({
    timeout: 15_000,
  });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（片源不支援原片直送）",
    { timeout: 15_000 },
  );
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.srcObject instanceof MediaStream && v.videoWidth > 0,
          ),
      { timeout: 15_000 },
    )
    .toBe(true);
});

test("落第三層雙端顯示原因，換片後同一連線自動恢復原片直送，且重整保留上傳設定", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  // 停用第二層編碼器並讓收看端拒絕 HEVC，確保先以 codec 落第三層，再換成 H.264 驗證自動恢復。
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await refuseCodec(viewer, "hev1");
  await enablePtDebug({ host, viewer });

  const invite = await startHostWithFile(host, hevcOpenGopMkv, {
    uploadMbps: "500",
  });
  await joinViewer(viewer, invite, "朋友甲");

  // 收看端解不了 HEVC → 落第三層，雙端顯示可讀原因且畫面正常走 RTP。
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（收看端不支援片源編碼）",
    { timeout: 20_000 },
  );
  await expect(host.getByTestId("passthrough-fallback-notice")).toContainText(
    "收看端不支援片源編碼",
    { timeout: 15_000 },
  );
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.srcObject instanceof MediaStream && v.videoWidth > 0,
          ),
      { timeout: 15_000 },
    )
    .toBe(true);

  // 房主在直播中換成 H.264 片源 → 同一條連線自動重新選層恢復「原片直送」！
  await host.getByLabel("選擇影片").setInputFiles(h264Mp4);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden({ timeout: 15_000 });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expect(host.getByTestId("passthrough-fallback-notice")).toBeHidden({
    timeout: 15_000,
  });
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.src.startsWith("blob:") && v.srcObject === null && !v.paused,
          ),
      { timeout: 20_000 },
    )
    .toBe(true);
  await expectSynced(host, viewer, 15_000);
  expect(await viewer.evaluate(() => window.observedPeers.length)).toBe(1);

  // 重新整理房主分頁：原片直送開關與 500 Mbps 上傳頻寬皆保留。
  await host.reload();
  await expect(host.getByTestId("passthrough-switch")).toBeChecked({
    timeout: 10_000,
  });
  await expect(host.getByTestId("passthrough-upload")).toHaveValue("500");
});
