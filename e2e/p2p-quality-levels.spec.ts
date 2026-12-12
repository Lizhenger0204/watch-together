import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observeVideoSegments, videoSegments } from "./passthrough-fps";
import { observePeers } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// 房間畫質的 Chrome E2E：驗證原片轉碼、即時轉播下限與各畫質等級。
// 第二層不可用時退到第三層，SDP 帶入解析度保底下限並回報即時送出 Mbps；
//    直播中改到「原片」（4K）時同一條連線重新協商，下限換成 9000 kbps。
// 3. T-151：四個畫質等級（最低／標準／高／超高畫質）在 WebCodecs quantizer 下輸出位元率隨等級遞增。

const clip4k = [
  ...readFileSync(
    fileURLToPath(new URL("./fixtures/h264-2160p-aac.mp4", import.meta.url)),
  ),
];

async function createHost(
  host: Page,
  fixtureRelPath: string,
  beforeLive?: () => Promise<void>,
) {
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const invite = await code.innerText();
  if (beforeLive) await beforeLive();
  await host
    .getByLabel("選擇影片")
    .setInputFiles(
      fileURLToPath(new URL(`./fixtures/${fixtureRelPath}`, import.meta.url)),
    );
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible();
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  await expect(host.getByRole("heading", { name: /^直播中：/ })).toBeVisible();
  return invite;
}

test("原片等級沿用片源解析度與 FPS，受原片位元率上限約束並顯示實際上傳", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });

  await observeVideoSegments(viewer);
  const originalClip = "passthrough/h264-2160p-8s-aac.mp4";
  const invite = await createHost(host, originalClip, () =>
    setRoomQuality(host, { level: "原片", height: "1080P", fps: "24 FPS" }),
  );
  const originalBytes = [
    ...readFileSync(new URL(`./fixtures/${originalClip}`, import.meta.url)),
  ];
  const source = await host.evaluate(async (input) => {
    const url = "/src/features/passthrough/host/source-model.ts";
    const { openSource } = (await import(
      /* @vite-ignore */ url
    )) as typeof import("../apps/web/src/features/passthrough/host/source-model");
    const result = await openSource(new Blob([new Uint8Array(input)]));
    if (!result.ok) throw new Error(result.reason);
    const { timeline, video } = result.model;
    const seconds = timeline.interval.end - timeline.interval.start;
    const videoBps =
      (video.samples.reduce((sum, sample) => sum + sample.size, 0) * 8) /
      seconds;
    const videoTicks = video.samples.reduce(
      (sum, sample) => sum + sample.duration,
      0,
    );
    const videoDuration = videoTicks / video.timescale;
    return { fps: video.frameRate, videoBps, videoDuration, seconds };
  }, originalBytes);
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼", {
    timeout: 20_000,
  });
  await expect
    .poll(() =>
      viewer.locator("video").evaluate((v: HTMLVideoElement) => ({
        mse: v.src.startsWith("blob:") && v.srcObject === null,
        height: v.videoHeight,
      })),
    )
    .toMatchObject({ mse: true, height: 2160 });
  await expect(host.getByText(/轉碼・/)).toBeVisible({ timeout: 15_000 });

  await expect
    .poll(
      async () =>
        (await videoSegments(viewer)).reduce(
          (sum, segment) => sum + segment.ticks,
          0,
        ) / 90_000,
    )
    .toBeGreaterThanOrEqual(source.videoDuration - 0.01);
  const segments = await videoSegments(viewer);
  const frames = segments.reduce((n, segment) => n + segment.frames, 0);
  const duration =
    segments.reduce((n, segment) => n + segment.ticks, 0) / 90_000;
  expect(frames / duration).toBeCloseTo(source.fps, 0);
  const videoBytes = segments.reduce((sum, segment) => sum + segment.bytes, 0);
  expect((videoBytes * 8) / source.seconds).toBeLessThanOrEqual(
    source.videoBps,
  );

  // 房主畫質面板顯示即時實際送出位元率。
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  await expect(panel.getByTestId("actual-send-bitrate")).toHaveText(
    /\d+(\.\d)? Mbps/,
    { timeout: 15_000 },
  );
});

test("原片等級在變動位元率的高複雜度片段維持轉碼", async ({ newRoomPage }) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await enablePtDebug({ host, viewer });
  const localPath =
    process.env.T150_VBR_FILE ??
    fileURLToPath(
      new URL("./fixtures/passthrough/h264-vbr-40s-aac.mp4", import.meta.url),
    );
  const invite = await hostRoom(host, {
    localPath,
    quality: { level: "原片" },
  });
  await joinAndWatch(viewer, invite, "朋友甲");
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.currentTime = 30.2;
  });
  await expect
    .poll(
      () =>
        viewer.locator("video").evaluate((video: HTMLVideoElement) => ({
          advanced: video.currentTime > 34 && !video.paused,
          mse: video.src.startsWith("blob:") && video.srcObject === null,
        })),
      { timeout: 20_000 },
    )
    .toEqual({ advanced: true, mse: true });
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
});

test("T-151：第二層不可用時退到第三層，SDP 帶 1080P 保底下限、顯示實際上傳，直播中改原片重新協商成 4K 下限", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await enablePtDebug({ host, viewer });

  // 等級用「原片」：保底 max(保底, 原片) 不被壓低。四個百分比等級在 4K 測試片（約 1.7 Mbps）上
  // 會把下限壓到等級上限（T-154 方案 B，quality-levels.md §1），驗不到解析度保底。
  const invite = await createHost(host, "h264-2160p-aac.mp4", () =>
    setRoomQuality(host, { level: "原片" }),
  );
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

  // 驗證房主套用的遠端 answer SDP 帶入 1080P 下限（3000 kbps）與起跳值。
  const remoteSdps = await host.evaluate(() =>
    window.observedPeers
      .filter((pc) => pc.signalingState !== "closed")
      .map((pc) => pc.remoteDescription?.sdp ?? ""),
  );
  expect(remoteSdps.length).toBeGreaterThan(0);
  expect(remoteSdps[0]).toContain("x-google-min-bitrate=3000");
  expect(remoteSdps[0]).toContain("x-google-start-bitrate=");

  // 驗證房主畫質面板顯示第三層實際上傳。
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  await expect(panel.getByTestId("actual-send-bitrate")).toHaveText(
    /\d+(\.\d)? Mbps/,
    { timeout: 15_000 },
  );
  await host.keyboard.press("Escape");

  // 直播中改到「原片」解析度（4K 片源）：同一條連線重新協商，answer 換成 4K 下限。
  await setRoomQuality(host, { height: "原片" });
  await expect
    .poll(
      () =>
        host.evaluate(() =>
          window.observedPeers
            .filter((pc) => pc.signalingState !== "closed")
            .map((pc) => pc.remoteDescription?.sdp ?? ""),
        ),
      { timeout: 15_000 },
    )
    .toEqual([expect.stringContaining("x-google-min-bitrate=9000")]);
  // 重新協商不打斷畫面：收看端仍是同一條第三層連線，解析度升到 4K。
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate((v: HTMLVideoElement) =>
            v.srcObject instanceof MediaStream ? v.videoHeight : 0,
          ),
      { timeout: 20_000 },
    )
    .toBe(2160);
});

test("T-151：WebCodecs 四個畫質等級（最低／標準／高／超高畫質）的實測位元率遞增", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const results = await page.evaluate(async (data) => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { openSource } = (await load(
      "/src/features/passthrough/host/source-model.ts",
    )) as typeof import("../apps/web/src/features/passthrough/host/source-model");
    const { audioSegments } = (await load(
      "/src/features/passthrough/host/segment-store.ts",
    )) as typeof import("../apps/web/src/features/passthrough/host/segment-store");
    const { TranscodeStore } = (await load(
      "/src/features/passthrough/transcode/transcode-store.ts",
    )) as typeof import("../apps/web/src/features/passthrough/transcode/transcode-store");
    const opened = await openSource(new Blob([new Uint8Array(data)]));
    if (!opened.ok) throw new Error(opened.reason);
    const model = opened.model;
    const original = audioSegments(model);
    // 與 shared 的 QUALITY_LEVEL_QP、1080P 參考位元率相同（頁面內不載入 shared）。
    const qps = { low: 32, standard: 26, high: 22, ultra: 18 } as const;
    const refs = {
      low: 4_000_000,
      standard: 8_000_000,
      high: 12_000_000,
      ultra: 20_000_000,
    } as const;
    const levels = ["low", "standard", "high", "ultra"] as const;
    const rows = [];
    for (const level of levels) {
      const store = new TranscodeStore(
        model,
        {
          height: 1080,
          level,
          qp: qps[level],
          bitrate: refs[level],
          maxVideoBitrate: 50_000_000,
        },
        original,
      );
      try {
        const speed = await store.trial();
        const measuredBps = store.measuredVideoBitrate ?? 0;
        rows.push({
          level,
          speed: Number(speed.toFixed(2)),
          measuredBps,
          diagnostics: store.diagnostics,
        });
      } catch (err) {
        throw new Error(
          `level=${level} rows=${JSON.stringify(model.plan.rows)} diag=${JSON.stringify(store.diagnostics)}: ${String(err)}`,
          { cause: err },
        );
      } finally {
        store.close();
      }
    }
    return rows;
  }, clip4k);
  console.log(JSON.stringify(results));
  expect(results).toHaveLength(4);
  for (const row of results) {
    expect(row.measuredBps).toBeGreaterThan(0);
    expect(row.diagnostics.encoder).toBeTruthy();
  }
  // 每個等級的實際輸出位元率應不低於前一個等級（超高 > 最低）。
  expect(results[3]!.measuredBps).toBeGreaterThan(results[0]!.measuredBps);
  expect(results[2]!.measuredBps).toBeGreaterThanOrEqual(
    results[1]!.measuredBps,
  );
});
