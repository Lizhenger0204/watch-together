import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { expectPlaying, observePeers } from "./p2p-media";
import { playMovie, startLive } from "./p2p-room";
import { test } from "./room-pages";

// BUG-007：收看端連不通（例如連的是房主電腦開的熱點）時，不可無限停在「連線中」。
// 測試環境的 ICE API 只回空清單（沒有 TURN）；收看端再強制 iceTransportPolicy: 'relay'，
// 就收集不到任何 candidate，ICE 必定連不通。

declare global {
  interface Window {
    blockIce: boolean;
  }
}

async function blockDirectIce(page: Page) {
  await page.addInitScript(() => {
    window.blockIce = true;
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(
          window.blockIce ? { ...config, iceTransportPolicy: "relay" } : config,
        );
      }
    };
  });
}

/** ICE 逾時 15 秒＋收集與協商的餘裕。 */
const FAIL_WITHIN = { timeout: 30_000 };

test("ICE 連不通：收看端顯示原因並自動重試，房主成員列表看得到狀態，手動重新連線後恢復", async ({
  newRoomPage,
}) => {
  test.setTimeout(150_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await observePeers(host);
  await observePeers(viewer);
  await blockDirectIce(viewer);

  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const invite = await code.innerText();
  await playMovie(host, "h264-aac");
  await startLive(host, "h264-aac");

  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill("朋友甲");
  await submitJoin(
    viewer,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  const member = host.getByRole("listitem").filter({ hasText: "朋友甲" });

  await test.step("逾時後顯示網路原因（不要求設定 TURN）並排定自動重試", async () => {
    // 等待重試只有 2 秒，原因與進度一次比對，避免逐項比對時畫面已進入重試。
    const alert = viewer.getByRole("alert");
    await expect(alert).toHaveText(
      /無法和房主直接連線。.*房主電腦開的熱點.*\n?稍後自動重試（第 1／3 次）…/s,
      FAIL_WITHIN,
    );
    await expect(viewer.getByText(/TURN/i)).toHaveCount(0);
    await expect(
      viewer.getByRole("button", { name: "重新連線", exact: true }),
    ).toBeVisible();
    await expect(member).toContainText(
      /無法直連・即將重試（第 1 次）|重試中（第 1 次）・上次無法直連/,
    );
  });

  await test.step("自動重試：換新的連線重新協商，房主看到「重試中」", async () => {
    await expect(viewer.getByRole("status")).toContainText(
      "正在自動重試（第 1／3 次）",
      FAIL_WITHIN,
    );
    await expect(member).toContainText("重試中（第 1 次）・上次無法直連");
    // 第一次重試同樣連不通，進入第 2 次等待。
    await expect(viewer.getByRole("alert")).toContainText(
      "稍後自動重試（第 2／3 次）",
      FAIL_WITHIN,
    );
    expect(
      await viewer.evaluate(() => window.observedPeers.length),
    ).toBeGreaterThanOrEqual(2);
  });

  await test.step("網路恢復後按「重新連線」：立即連上，房主看到觀看中", async () => {
    await viewer.evaluate(() => {
      window.blockIce = false;
    });
    await viewer.getByRole("button", { name: "重新連線", exact: true }).click();
    await expectPlaying(viewer);
    await expect(member).toContainText("觀看中");
    await expect(member).not.toContainText("重試");
    await expect(viewer.getByRole("alert")).toHaveCount(0);
  });
});
