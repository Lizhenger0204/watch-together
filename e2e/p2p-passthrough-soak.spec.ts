import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { expect } from "@playwright/test";
import { observePeers } from "./p2p-media";
import { joinAndWatch } from "./passthrough-room";
import {
  installRateTrace,
  rateWindows,
  readRateTrace,
} from "./passthrough-rate-trace";
import { test } from "./room-pages";

// BUG-006 長時間實測（手動）：設 PT_SOAK_FILE=本機影片路徑才會跑，素材不 commit。
// 每 10 秒記錄超前量、recv10s、那幾段的局部位元率、倍數、cum/b、掉幀、層級；
// 驗收：超前量不再一路下降、10 秒窗 ≤ 1.05 × 局部位元率、沒有 silent。
// 例（正式建置）：pnpm --filter @project/web build 後，
//   E2E_WEB_COMMAND='pnpm exec concurrently -k "pnpm --filter @project/web exec vite preview --port 5293 --strictPort" "pnpm --filter @project/signal dev"' \
//   WEB_PORT=5293 SIGNAL_PORT=8907 PT_SOAK_FILE=/path/4k.mkv PT_SOAK_OUT=/tmp/soak.json \
//   pnpm e2e --project=chrome p2p-passthrough-soak

const file = process.env.PT_SOAK_FILE;
const seconds = Number(process.env.PT_SOAK_SECONDS ?? 620);

test("原片直送長時間配速跟著片子走（BUG-006 實測）", async ({
  newRoomPage,
}) => {
  test.skip(!file, "沒有設定 PT_SOAK_FILE");
  test.setTimeout((seconds + 240) * 1000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await installRateTrace(viewer);

  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByTestId("passthrough-switch").check();
  const upload = process.env.PT_SOAK_UPLOAD;
  if (upload) await host.getByTestId("passthrough-upload").selectOption(upload);
  const analyzeStart = Date.now();
  await host.getByLabel("選擇影片").setInputFiles(file!);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 120_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden({
    timeout: 120_000,
  });
  const analyzeMs = Date.now() - analyzeStart;
  // 房間畫質低於原片時不送原片（BUG-010 決定）：解析度、位元率、FPS 都調到「原片」。
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  for (const label of ["解析度", "位元率", "FPS"])
    await panel.getByLabel(label).press("End");
  await expect(panel.getByLabel("位元率")).toHaveAttribute(
    "aria-valuetext",
    /原片/,
  );
  await host.keyboard.press("Escape");
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  await joinAndWatch(viewer, await code.innerText(), "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 60_000,
  });

  const log: Record<string, number | string>[] = [];
  const started = Date.now();
  while (Date.now() - started < seconds * 1000) {
    await viewer.waitForTimeout(10_000);
    const trace = await readRateTrace(viewer);
    const pt = trace.samples.filter((s) => s.tier === "passthrough");
    const w = rateWindows(trace, 10).at(-1);
    const last = trace.samples.at(-1)!;
    if (!w || !pt[0]) continue;
    const row = {
      t: Math.round(w.t),
      tier: last.tier,
      ahead: +last.ahead.toFixed(2),
      recv10sMbps: +(w.recvBps / 1e6).toFixed(2),
      local10sMbps: +(w.localBps / 1e6).toFixed(2),
      ratio10s: +w.ratio.toFixed(4),
      cumOverB: +(
        ((last.bytes - pt[0].bytes) * 8) /
        ((last.at - pt[0].at) / 1000) /
        trace.bitrate
      ).toFixed(4),
      idleTotalS: +last.idle.toFixed(2),
      dropped: last.dropped,
      frames: last.frames,
      silent: trace.silent,
    };
    log.push(row);
    console.log(JSON.stringify(row));
  }

  const trace = await readRateTrace(viewer);
  const tenSec = rateWindows(trace, 10, true);
  const aheads = log.map((r) => r.ahead as number);
  const summary = {
    file: basename(file!),
    analyzeMs,
    bitrate: trace.bitrate,
    maxRatio10s: Math.max(...tenSec.map((w) => w.ratio)),
    maxRecv10sMbps: Math.max(...tenSec.map((w) => w.recvBps)) / 1e6,
    firstMinuteAhead: aheads.slice(0, 6),
    lastTwoMinutesMinAhead: Math.min(...aheads.slice(-12)),
    liveReasons: trace.liveReasons,
    dupReqs: trace.dupReqs,
  };
  console.log(JSON.stringify(summary));
  if (process.env.PT_SOAK_OUT)
    writeFileSync(
      process.env.PT_SOAK_OUT,
      JSON.stringify({ summary, log, windows: tenSec }, null, 1),
    );

  expect(trace.silent).toBe(0);
  expect(trace.liveReasons).toEqual([]);
  // 10 秒窗：收到速率 ≤ 1.05 × 那幾段的局部位元率（2% 為 vt 50 ms 落後與取樣邊界）。
  expect(summary.maxRatio10s).toBeLessThanOrEqual(1.05 * 1.02);
  // 超前量不再一路下降：最後兩分鐘都高於開頭第一分鐘的平均。
  const firstMean =
    summary.firstMinuteAhead.reduce((a, b) => a + b, 0) /
    Math.max(1, summary.firstMinuteAhead.length);
  expect(summary.lastTwoMinutesMinAhead).toBeGreaterThanOrEqual(firstMean);
});
