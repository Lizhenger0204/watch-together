import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { setRoomQuality } from "./passthrough-traffic";

// 第二層：收看端用 MSE 播放轉碼後的片段並和房主同步。
const fixturePath = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}.mp4`, import.meta.url));

export async function hostRoom(
  host: Page,
  source:
    | string
    | {
        localPath: string;
        quality: Parameters<typeof setRoomQuality>[1];
        startPaused?: boolean;
      } = "h264-gop2-30s-aac",
  beforePlay?: () => Promise<void>,
) {
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  // 選片前就設好，避免選片後才改畫質而多開一次試轉。
  await setRoomQuality(
    host,
    typeof source === "string" ? { level: "標準" } : source.quality,
  );
  const path =
    typeof source === "string" ? fixturePath(source) : source.localPath;
  await host.getByLabel("選擇影片").setInputFiles(path);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden();
  await beforePlay?.();
  // 30 秒的素材：循環播放，避免在斷言前播完（播完重播時收看端照跳轉處理）。
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.loop = true;
  });
  if (typeof source === "string" || !source.startPaused)
    await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  const name = basename(path);
  const title = name.replace(/\.[^.]+$/, "") || name;
  await expect(
    host.getByRole("heading", {
      name: `直播中：${title}`,
      exact: true,
    }),
  ).toBeVisible();
  return code.innerText();
}

export async function joinAndWatch(
  viewer: Page,
  invite: string,
  nickname: string,
  { click = true }: { click?: boolean } = {},
) {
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
  // 第二層：<video> 由 MSE 播放（blob: URL），不綁 srcObject。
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
  if (!click) return;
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
export async function drift(host: Page, viewer: Page) {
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

export async function expectSynced(host: Page, viewer: Page, timeout: number) {
  await expect
    .poll(() => drift(host, viewer), { timeout, intervals: [250] })
    .toBeLessThan(0.1);
}

/** 失敗時方便判讀：輸出第二層的診斷紀錄（不含 token、SDP、IP）。 */
export async function enablePtDebug(pages: Record<string, Page>) {
  for (const [name, page] of Object.entries(pages)) {
    await page.addInitScript(() => {
      (globalThis as { __PT_DEBUG__?: boolean }).__PT_DEBUG__ = true;
    });
    page.on("console", (m) => {
      if (m.text().startsWith("[pt]")) console.log(name, m.text());
    });
  }
}

/**
 * 關掉第二層的片段預算（T-154 等級上限＝原片百分比）：測試片位元率極低，預算會把 QP 拉到 50 以上。
 * 只給驗色彩、配速等「不是驗位元率上限」的案例用；保留真的轉碼、WebRTC 與 MSE。
 */
export async function withoutLevelBudget(host: Page) {
  await host.route(
    "**/src/features/passthrough/transcode/rate-guard.ts",
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const marker = "export function sourceSlotByteLimits(";
      expect(body).toContain(marker);
      await route.fulfill({
        response,
        body: body.replace(
          marker,
          "export function sourceSlotByteLimits() { return []; }\nfunction originalSourceSlotByteLimits(",
        ),
      });
    },
  );
}
