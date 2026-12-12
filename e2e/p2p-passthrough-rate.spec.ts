import { expect } from "@playwright/test";
import { observePeers } from "./p2p-media";
import {
  expectSynced,
  hostRoom,
  joinAndWatch,
  withoutLevelBudget,
} from "./passthrough-room";
import {
  installRateTrace,
  leadSeconds,
  rateWindows,
  readRateTrace,
} from "./passthrough-rate-trace";
import { test } from "./room-pages";

// BUG-006 真 Chrome E2E：雙水位配速（使用者決定 2026-12-02，附錄 C §4 條件 1）。
// 素材每 4 秒交替高低複雜度，量測轉碼輸出的局部位元率、總長 40 秒，上傳選 500 Mbps 確認不是被預算壓住：
// 1. 起播達 4 秒門檻才現新畫面；
// 2. 低於 10 秒快速補到 10 秒；
// 3. 10～20 秒穩態在高、低碼率段都依局部位元率 b_k 的 1.0 倍送，持續有請求、影格與媒體進度；
// 4. 房主暫停讓超前量漲到上限 LEAD_S（20 秒，離片尾仍有未送段）後確實停送。
// 全程斷言零重疊請求、沒有 silent 與任何非預期降層。

test("轉碼雙水位：快速補、穩態高低碼率段 1.0 × b_k、觸及上限停送，起播先有 4 秒", async ({
  newRoomPage,
}, testInfo) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  let browserErrors = 0;
  for (const page of [host, viewer]) {
    page.on("pageerror", () => browserErrors++);
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors++;
    });
  }
  await Promise.all([host, viewer].map(observePeers));
  await installRateTrace(viewer);
  // 驗配速、不驗 T-154 位元率上限：預算會把高低碼率段都壓到 QP 上限，局部位元率失去高低差。
  await withoutLevelBudget(host);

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

  // 分區 1，直接以送給房主的 status 驗證低水位和補片期間的有效流量。
  await expect
    .poll(async () =>
      (await readRateTrace(viewer)).watermarks.some((s) => s.ahead >= 10),
    )
    .toBe(true);
  const video = viewer.locator("video");
  await expect(video).toHaveCSS("opacity", "1");
  await video.screenshot({ path: testInfo.outputPath("start.png") });
  const firstFill = await readRateTrace(viewer);
  const steadyFrom = firstFill.samples.length;
  const reached = firstFill.watermarks.find((s) => s.ahead >= 10)!;
  const filling = firstFill.watermarks.find(
    (s) => s.at < reached.at && s.ahead < 10,
  );
  expect(filling).toBeDefined();
  expect(reached.bytes).toBeGreaterThan(filling!.bytes);
  expect(
    ((reached.bytes - filling!.bytes) * 8000) / (reached.at - filling!.at),
  ).toBeLessThanOrEqual(100_000_000);

  // 分區 2（10～20 秒）：穩態觀察 12 秒（高低碼率段各至少經過一次，且房主仍停在 ~15 秒、離 40 秒片尾 > 20 秒）。
  await viewer.waitForTimeout(12_000);
  const steadyTrace = await readRateTrace(viewer);
  await video.screenshot({ path: testInfo.outputPath("steady.png") });
  const steadyEnd = steadyTrace.samples.length;
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");

  // 分區 3（> 20 秒上限停送）：房主暫停，讓穩態續送到上限 LEAD_S（20 秒），確認還沒到片尾就停送。
  const high = leadSeconds(steadyTrace.bitrate);
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.pause();
  });
  await expect
    .poll(
      async () => (await readRateTrace(viewer)).watermarks.at(-1)?.ahead ?? 0,
      { timeout: 15_000, intervals: [500] },
    )
    .toBeGreaterThanOrEqual(high);
  // 等當前已在途的整段收尾（至多 1 段約 1 秒），再確認停送期間不再收新位元組。
  await viewer.waitForTimeout(1_500);
  const atPause = await readRateTrace(viewer);
  const capSample = atPause.samples.at(-1)!;
  await viewer.waitForTimeout(3_000);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");

  const paused = await readRateTrace(viewer);
  await video.screenshot({ path: testInfo.outputPath("paused.png") });
  const afterPauseSample = paused.samples.at(-1)!;
  const lastPaused = paused.watermarks.at(-1)!;
  expect(lastPaused.ahead).toBeGreaterThanOrEqual(high);
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect
    .poll(
      async () => {
        const resumed = await readRateTrace(viewer);
        const last = resumed.samples.at(-1)!;
        return (
          resumed.watermarks.some(
            (point) => point.at > lastPaused.at && point.ahead < high,
          ) &&
          last.bytes > afterPauseSample.bytes &&
          last.frames - last.dropped >
            afterPauseSample.frames - afterPauseSample.dropped &&
          last.time > afterPauseSample.time
        );
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  await expectSynced(host, viewer, 10_000);
  const trace = await readRateTrace(viewer);
  const observed = steadyTrace.samples.slice(steadyFrom, steadyEnd);
  const windows = rateWindows(
    {
      ...steadyTrace,
      samples: steadyTrace.samples.slice(
        Math.max(0, steadyFrom - 1),
        steadyEnd,
      ),
    },
    3,
    true,
  ).filter((w) => w.steady);
  const minBps = Math.min(...windows.map((w) => w.localBps));
  const maxBps = Math.max(...windows.map((w) => w.localBps));
  const hi = windows.filter((w) => w.localBps >= maxBps * 0.9);
  const lo = windows.filter((w) => w.localBps <= minBps * 1.1);
  expect(maxBps).toBeGreaterThan(minBps * 1.5);
  const mean = (list: typeof windows) =>
    list.reduce((sum, w) => sum + w.ratio, 0) / Math.max(1, list.length);
  console.log(
    JSON.stringify({
      bitrate: trace.bitrate,
      high,
      firstStart: trace.starts[0],
      firstFrame: trace.firstFrame,
      maxAhead: Math.max(...trace.samples.map((s) => s.ahead)),
      capAhead: +capSample.ahead.toFixed(2),
      capEndGapS: +(
        trace.duration -
        (capSample.time + capSample.ahead)
      ).toFixed(2),
      pauseDeltaBytes: afterPauseSample.bytes - capSample.bytes,
      hiRatio: mean(hi),
      loRatio: mean(lo),
      windows: windows.map((w) => [
        Math.round(w.localBps / 1000),
        +w.ratio.toFixed(2),
        +w.aheadStart.toFixed(1),
        w.reqs,
      ]),
      dropped: afterPauseSample.dropped,
      frames: afterPauseSample.frames,
    }),
  );

  expect(browserErrors).toBe(0);
  expect(trace.bitrate).toBeGreaterThan(0);
  expect(trace.dupReqs).toBe(0);
  expect(trace.silent).toBe(0);
  expect(trace.demotions).toBe(0);
  expect(trace.liveReasons).toEqual([]);
  // 起播門檻：開播與首次呈現新畫面時已有 4 秒（片尾前不足時截到片尾；0.5 秒為取樣誤差）。
  const start = trace.starts[0]!;
  expect(start.ahead).toBeGreaterThanOrEqual(
    Math.min(4, start.end - start.time) - 0.5,
  );
  expect(trace.firstFrame).not.toBeNull();
  expect(trace.firstFrame!.ahead).toBeGreaterThanOrEqual(
    Math.min(4, trace.firstFrame!.end - trace.firstFrame!.time) - 0.5,
  );
  // 上限生效：全程不超過 LEAD_S 加一段（1 秒）的整段附加誤差。
  for (const s of trace.samples)
    expect(s.ahead).toBeLessThanOrEqual(high + 1.5);
  // 確實是因觸及 20 秒上限停送，而不是撞到 40 秒片尾沒資料可送。
  expect(trace.duration - (capSample.time + capSample.ahead)).toBeGreaterThan(
    2,
  );
  expect(afterPauseSample.bytes - capSample.bytes).toBe(0);
  // 穩態期間播放、影格、請求與收到的媒體一直在前進（不會首播後就停送）。
  expect(observed.length).toBeGreaterThanOrEqual(10);
  expect(windows.length).toBeGreaterThanOrEqual(2);
  for (const w of windows) {
    expect(w.played).toBeGreaterThan(2);
    expect(w.frames).toBeGreaterThan(0);
    expect(w.reqs).toBeGreaterThan(0);
    expect(w.ratio).toBeGreaterThan(0.5);
    expect(w.ratio).toBeLessThan(1.5);
  }
  // 高、低碼率段都依 b_k 的 1.0 倍送：照全片平均送的話高段約 0.6、低段約 3。
  expect(hi.length).toBeGreaterThan(0);
  expect(lo.length).toBeGreaterThan(0);
  expect(mean(hi)).toBeGreaterThan(0.8);
  expect(mean(hi)).toBeLessThan(1.2);
  expect(mean(lo)).toBeGreaterThan(0.8);
  expect(mean(lo)).toBeLessThan(1.2);
});
