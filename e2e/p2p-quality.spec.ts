import { expect, type Page } from "@playwright/test";
import { openLiveRoom } from "./p2p-room";
import { test } from "./room-pages";

/** 房主每條未關閉連線的 video sender 編碼參數（第二層暫停 RTP 時仍從 video transceiver 讀參數）。 */
function videoEncodings(host: Page) {
  return host.evaluate(() =>
    window.observedPeers
      .filter((pc) => pc.signalingState !== "closed")
      .map((pc) => {
        const transceiver = pc
          .getTransceivers()
          .find((t) => t.receiver.track?.kind === "video");
        const sender =
          transceiver?.sender ??
          pc
            .getSenders()
            .find((candidate) => candidate.track?.kind === "video");
        const encoding = sender?.getParameters().encodings[0];
        return {
          maxBitrate: encoding?.maxBitrate,
          maxFramerate: encoding?.maxFramerate ?? null,
        };
      }),
  );
}

test("直播中用畫質面板的滑桿調整，現有連線即時套用新的畫質等級與 FPS", async ({
  newRoomPage,
}) => {
  const { host } = await openLiveRoom(newRoomPage);
  // T-154：測試片 90P 約 0.2 Mbps，標準（45%）與超高畫質（80%）扣掉音訊 128 kbps 都不到 300 kbps，
  // 第三層影像上限取技術下限 300 kbps（quality-levels.md §1 方案 B）；這裡改驗等級與 FPS 確實即時套用。
  await expect
    .poll(() => videoEncodings(host))
    .toEqual([
      { maxBitrate: 300_000, maxFramerate: 30 },
      { maxBitrate: 300_000, maxFramerate: 30 },
    ]);

  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });

  // 滑鼠拖到「超高畫質」（5 檔中的第 4 檔，index 3/4）再放開（放開的位置在滑桿外也要送出）。
  const level = panel.getByLabel("畫質等級");
  const box = (await level.boundingBox())!;
  await host.mouse.move(box.x + 2, box.y + box.height / 2);
  await host.mouse.down();
  await host.mouse.move(box.x + (box.width * 3) / 4, box.y + 40, {
    steps: 6,
  });
  await host.mouse.up();
  // 鍵盤把 FPS 調到「原片」（不限制幀率）。
  await panel.getByLabel("FPS").press("End");

  await expect
    .poll(() => videoEncodings(host))
    .toEqual([
      { maxBitrate: 300_000, maxFramerate: null },
      { maxBitrate: 300_000, maxFramerate: null },
    ]);
  await expect(panel.getByLabel("畫質等級")).toHaveAttribute(
    "aria-valuetext",
    /^超高畫質（原片 80%・約 [\d.]+ Mbps）$/,
  );
  // 片源只有 90P：高於片源的數字檔位不可選，但「原片」永遠可選；按鈕顯示實際送出的高度。
  const height = panel.getByLabel("解析度");
  await expect(height).toHaveAttribute("aria-valuetext", "90P（片源）");
  await expect(host.getByRole("button", { name: "畫質：90P" })).toBeVisible();
  await height.press("Home");
  await expect(host.getByRole("button", { name: "畫質：90P" })).toBeVisible();
  await height.press("End");
  await expect(height).toHaveAttribute("aria-valuetext", "原片（90P）");
  await expect(
    host.getByRole("button", { name: "畫質：原片（90P）" }),
  ).toBeVisible();
});
