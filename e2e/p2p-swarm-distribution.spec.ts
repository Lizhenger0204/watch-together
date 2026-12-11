import { expect, type Page } from "@playwright/test";
import {
  enablePtDebug,
  expectSynced,
  hostRoom,
  joinAndWatch,
  withoutLevelBudget,
} from "./passthrough-room";
import { test } from "./room-pages";
import { instrumentSwarm, swarmCounters } from "./swarm-instrument";

// T-147（ADR 0007 D13、附錄 D）：3 位收看者的種子式散布。
// 房主把上傳頻寬壓到只夠直送一份（k = 1），其他兩份必須由收看者轉送；
// 其中一位收看者竄改他轉送的資料，其他人驗證失敗後改向房主補拿，壞塊不能附加到 MSE、也不能再轉送。

/**
 * 30 秒片源以低上傳設定轉碼。上傳 1.4 Mbps → B = 0.98 Mbps、0.8B = 0.784 Mbps：
 * 房主只放得下 1 份直送（k = 1），其他人要靠轉送（附錄 D §8）。選單沒有這麼小的選項，測試自己加一個。
 */
async function limitHostUpload(host: Page) {
  const select = host.getByTestId("passthrough-upload");
  await select.evaluate((element: HTMLSelectElement) => {
    const option = document.createElement("option");
    option.value = "1.4";
    option.textContent = "1.4 Mbps（測試）";
    element.append(option);
  });
  await select.selectOption("1.4");
}

/** 進房、點「開始觀看」，等 MSE 接上（房主暫停中，所以不等畫面前進）。 */
async function joinAndClick(page: Page, invite: string, nickname: string) {
  await joinAndWatch(page, invite, nickname, { click: false });
  await page.getByRole("button", { name: /點擊開始觀看/ }).click();
}

/** 等這位收看者開始幫忙轉送（超前量到 10 秒才會開始，附錄 D §7）。 */
async function waitRelaying(page: Page) {
  await expect
    .poll(async () => (await swarmCounters(page)).relayOn, {
      timeout: 60_000,
      intervals: [500],
    })
    .toBeGreaterThan(0);
}

test("3 位收看者互相轉送；竄改的壞塊不上播放器、不被轉送，播放持續同步", async ({
  newRoomPage,
}) => {
  test.setTimeout(240_000);
  const [host, a, b, c] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await instrumentSwarm(a);
  await instrumentSwarm(b);
  await instrumentSwarm(c, true);
  await enablePtDebug({ host, a, b, c });
  // 驗散布、不驗 T-154 位元率上限：預算會把轉碼壓到約 0.13 Mbps，房主限速 1.4 Mbps 就夠送全房，不會互相轉送。
  await withoutLevelBudget(host);

  const invite = await hostRoom(host, undefined, async () => {
    await host.getByTestId("swarm-switch").check();
    await expect(host.getByText(/開啟『收看者互相轉送』後/)).toBeVisible();
    await limitHostUpload(host);
  });
  // 房主先暫停：收看者不受即時期限限制，先到的人能緩衝到超前 10 秒、開始轉送（附錄 D §7）。
  // 30 秒的片會循環，循環時全員重新定位，測試不能跨過那一刻。
  const hostVideo = host.locator("video");
  await host.getByRole("button", { name: "暫停", exact: true }).click();
  await expect(hostVideo).toHaveJSProperty("paused", true);

  // 竄改者先進房、先開始轉送，後到的人才會被指派向他拿。
  await joinAndClick(c, invite, "朋友丙");
  await waitRelaying(c);
  await joinAndClick(a, invite, "朋友甲");
  await joinAndClick(b, invite, "朋友乙");

  // 收看端看到進房提示與「幫忙轉送」設定（桌面預設幫忙轉送）。
  for (const page of [a, b, c]) {
    await expect(page.getByTestId("swarm-relay")).toBeVisible();
    await expect(page.getByText(/這個房間開啟了『互相轉送』/)).toBeVisible();
    await expect(page.getByTestId("swarm-upload")).toHaveValue("30");
  }

  // 真的有收看者之間的轉送（不是全部由房主直送），而且竄改者被抓到並檢舉。
  await expect
    .poll(
      async () =>
        (await swarmCounters(a)).received + (await swarmCounters(b)).received,
      { timeout: 30_000, intervals: [500] },
    )
    .toBeGreaterThan(0);
  await expect
    .poll(
      async () => (await swarmCounters(a)).bad + (await swarmCounters(b)).bad,
      { timeout: 30_000, intervals: [500] },
    )
    .toBeGreaterThan(0);

  // 竄改者被封鎖後，A、B 改向房主補拿；等他們也超前 10 秒、開始互相轉送再恢復播放
  // （房主只放得下 1 份直送，k = 1）。
  await waitRelaying(a);
  await waitRelaying(b);
  // 暫停期間房主一直停著（沒有被全房等待之類的流程恢復播放）。
  await expect(hostVideo).toHaveJSProperty("paused", true);
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(hostVideo).toHaveJSProperty("paused", false);
  // 讓檢舉後的改派、向房主補拿跑一陣子。
  await a.waitForTimeout(8_000);
  for (const page of [a, b]) {
    const counters = await swarmCounters(page);
    expect(counters.appendedTampered).toBe(0);
    expect(counters.forwardedTampered).toBe(0);
    expect(
      await page
        .locator("video")
        .evaluate((v: HTMLVideoElement) => v.error === null),
    ).toBe(true);
    await expectSynced(host, page, 20_000);
  }
  // 竄改者自己收到的都是驗證過的資料。
  expect((await swarmCounters(c)).appendedTampered).toBe(0);
});
