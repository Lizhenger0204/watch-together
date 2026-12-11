import { expect } from "@playwright/test";
import { expectSynced, hostRoom, joinAndWatch } from "./passthrough-room";
import { installRateTrace, readRateTrace } from "./passthrough-rate-trace";
import { test } from "./room-pages";

// T-154：正式片段預算（「標準」= 原片 45%）下的雙水位路徑。
// 其他配速／散布案例以 `withoutLevelBudget` 關掉預算來驗高低碼率差；這裡補回正式路徑：
// 超出預算的重轉不能把供片速度拖到起播門檻、10 秒低水位或穩態播放出問題。

test("正式片段預算（標準 45%）下：起播有 4 秒、補到 10 秒、穩態不卡頓、不降層", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  let browserErrors = 0;
  for (const page of [host, viewer]) {
    page.on("pageerror", () => browserErrors++);
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors++;
    });
  }
  await installRateTrace(viewer);

  const invite = await hostRoom(
    host,
    "passthrough/h264-vbr-40s-aac",
    async () => {
      await host.getByTestId("passthrough-upload").selectOption("500");
    },
  );
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼", {
    timeout: 20_000,
  });
  await expectSynced(host, viewer, 20_000);
  await expect
    .poll(
      async () =>
        (await readRateTrace(viewer)).watermarks.some((s) => s.ahead >= 10),
      { timeout: 30_000, intervals: [500] },
    )
    .toBe(true);
  const reached = (await readRateTrace(viewer)).samples.at(-1)!;

  // 穩態 10 秒：房主播放位置仍在 40 秒片尾之前，不跨循環。
  await viewer.waitForTimeout(10_000);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expectSynced(host, viewer, 10_000);
  const trace = await readRateTrace(viewer);
  const last = trace.samples.at(-1)!;
  console.log(
    JSON.stringify({
      bitrate: trace.bitrate,
      start: trace.starts[0],
      stalls: last.stalls,
      stallsAfter10: last.stalls - reached.stalls,
      played: last.time - reached.time,
    }),
  );

  expect(browserErrors).toBe(0);
  expect(trace.dupReqs).toBe(0);
  expect(trace.silent).toBe(0);
  expect(trace.demotions).toBe(0);
  expect(trace.liveReasons).toEqual([]);
  const start = trace.starts[0]!;
  expect(start.ahead).toBeGreaterThanOrEqual(
    Math.min(4, start.end - start.time) - 0.5,
  );
  // 補到 10 秒後不再缺資料卡住，播放持續前進。
  expect(last.stalls - reached.stalls).toBe(0);
  expect(last.time - reached.time).toBeGreaterThan(8);
});
