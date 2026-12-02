import { expect } from "@playwright/test";
import { observePeers } from "./p2p-media";
import {
  enablePtDebug,
  expectSynced,
  hostRoom,
  joinAndWatch,
} from "./passthrough-room";
import {
  installRateTrace,
  rateWindows,
  readRateTrace,
} from "./passthrough-rate-trace";
import { test } from "./room-pages";

// BUG-006 真 Chrome E2E（內建 fixture，不依賴 ffmpeg）：配速跟著片段表時段的局部位元率 b_k，
// 超前量不足時最多 1.05 倍（使用者決定 2026-12-02，附錄 C §4 條件 1）。上傳頻寬故意選 500 Mbps，
// 確認不是被預算壓住。另外檢查零重複請求、沒有 silent，並記錄收看端掉幀。

test("原片直送接收速率 ≤ 1.05 × 那幾段的局部位元率，且零重複片段請求", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });
  await installRateTrace(viewer);

  const invite = await hostRoom(host, "h264-gop2-30s-aac", async () => {
    await host.getByTestId("passthrough-upload").selectOption("500");
  });
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expectSynced(host, viewer, 20_000);
  await viewer.waitForTimeout(10_000);
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");

  const trace = await readRateTrace(viewer);
  const windows = rateWindows(trace, 3, true);
  const pt = trace.samples.filter((s) => s.tier === "passthrough");
  const span = (pt.at(-1)!.at - pt[0]!.at) / 1000;
  const overall = (pt.at(-1)!.media - pt[0]!.media) / span;
  console.log(
    JSON.stringify({
      bitrate: trace.bitrate,
      overall,
      maxRatio3s: Math.max(...windows.map((w) => w.ratio)),
      maxRecv3s: Math.max(...windows.map((w) => w.recvBps)),
      dropped: pt.at(-1)!.dropped,
      frames: pt.at(-1)!.frames,
    }),
  );

  expect(trace.bitrate).toBeGreaterThan(0);
  expect(trace.dupReqs).toBe(0);
  expect(trace.silent).toBe(0);
  expect(windows.length).toBeGreaterThan(3);
  // 每秒收到的媒體秒數 ≤ 1.05（追趕上限）；3 秒窗容許 vt 50 ms 落後與取樣邊界的誤差。
  expect(overall).toBeLessThanOrEqual(1.05 * 1.02);
  for (const w of windows) expect(w.ratio).toBeLessThanOrEqual(1.05 * 1.05);
  // 舊版 6× 追趕會把 500 Mbps 上傳灌到 100 Mbps 通道上限；現在遠低於此。
  for (const w of windows)
    expect(w.recvBps).toBeLessThanOrEqual(w.localBps * 1.05 * 1.05);
});
