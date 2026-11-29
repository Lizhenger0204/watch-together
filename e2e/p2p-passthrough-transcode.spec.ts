import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { observePeers } from "./p2p-media";
import {
  enablePtDebug,
  expectSynced,
  hostRoom,
  joinAndWatch,
} from "./passthrough-room";
import { test } from "./room-pages";

// T-144（ADR 0007 D6）：第二層轉碼在真 Chrome 上的 WebCodecs 管線（不經 ICE）：
// 4K H.264 → 1080P H.264（每個時段起點關鍵影格），封成 fMP4 後用 MSE 播放，原音軌不動。

const bytes = [
  ...readFileSync(
    fileURLToPath(new URL("./fixtures/h264-2160p-aac.mp4", import.meta.url)),
  ),
];

test("4K 片源轉成 1080P：試轉倍速、MSE 播放高度 1080、時段都有關鍵影格", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const result = await page.evaluate(async (data) => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { openSource } = (await load(
      "/src/features/passthrough/host/source-model.ts",
    )) as typeof import("../apps/web/src/features/passthrough/host/source-model");
    const { SegmentStore } = (await load(
      "/src/features/passthrough/host/segment-store.ts",
    )) as typeof import("../apps/web/src/features/passthrough/host/segment-store");
    const { TranscodeStore } = (await load(
      "/src/features/passthrough/transcode/transcode-store.ts",
    )) as typeof import("../apps/web/src/features/passthrough/transcode/transcode-store");
    const opened = await openSource(new Blob([new Uint8Array(data)]));
    if (!opened.ok) return { error: opened.reason };
    const model = opened.model;
    const original = new SegmentStore(model);
    const store = new TranscodeStore(
      model,
      { height: 1080, bitrate: 8_000_000 },
      original,
    );
    const speed = await store.trial();
    const ms = new MediaSource();
    const video = document.createElement("video");
    video.muted = true;
    document.body.append(video);
    video.src = URL.createObjectURL(ms);
    await new Promise((r) =>
      ms.addEventListener("sourceopen", r, { once: true }),
    );
    const vb = ms.addSourceBuffer(store.mime!);
    const ab = model.audio ? ms.addSourceBuffer(model.audio.mime) : null;
    const append = (b: SourceBuffer, bytes: Uint8Array<ArrayBuffer>) =>
      new Promise<void>((resolve, reject) => {
        b.addEventListener("updateend", () => resolve(), { once: true });
        b.addEventListener("error", () => reject(new Error("append")), {
          once: true,
        });
        b.appendBuffer(bytes);
      });
    vb.timestampOffset = -model.timeline.offset;
    await append(vb, (await store.init(0)).bytes);
    if (ab) {
      ab.timestampOffset = -model.timeline.offset;
      await append(ab, (await original.init(1)).bytes);
    }
    const n = Math.min(model.plan.rows.length, 4);
    for (let i = 0; i < n; i++) {
      await append(vb, (await store.segment(0, i)).bytes);
      if (ab && original.size(1, i) > 0)
        await append(ab, (await original.segment(1, i)).bytes);
    }
    await video.play().catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    return {
      speed,
      height: video.videoHeight,
      width: video.videoWidth,
      buffered: [...Array(vb.buffered.length).keys()].map((i) => [
        vb.buffered.start(i),
        vb.buffered.end(i),
      ]),
      currentTime: video.currentTime,
      expectedEnd: model.plan.rows[n - 1]![1],
      frames: video.getVideoPlaybackQuality().totalVideoFrames,
      mime: store.mime,
    };
  }, bytes);
  console.log(JSON.stringify(result));
  expect(result).not.toHaveProperty("error");
  expect(result.height).toBe(1080);
  expect(result.speed).toBeGreaterThan(1.2);
  expect(result.currentTime).toBeGreaterThan(0.5);
  expect(result.buffered).toHaveLength(1);
  expect(result.buffered?.[0]?.[1]).toBeCloseTo(result.expectedEnd!, 2);
});

async function viewerHeight(viewer: Page) {
  return viewer.locator("video").evaluate((v: HTMLVideoElement) => ({
    mse: v.src.startsWith("blob:") && v.srcObject === null,
    live: v.srcObject instanceof MediaStream,
    height: v.videoHeight,
  }));
}

test("P2P：4K 片源、房間畫質 1080P → 收看端走第二層轉碼（videoHeight 1080），房主看到「轉碼」", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });
  const trial = host.waitForEvent("console", {
    predicate: (message) => message.text().startsWith("[pt] transcode trial "),
  });
  const invite = await hostRoom(host, "h264-2160p-aac", async () => {
    // 選片即開始試轉。先等試轉完成，避免同時播放 4K 預覽影響驗收機的編解碼速度。
    const speed = Number((await trial).text().split(" ").at(-1));
    expect(speed).toBeGreaterThanOrEqual(1.2);
  });
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect
    .poll(() => viewerHeight(viewer), { timeout: 20_000 })
    .toMatchObject({ mse: true, height: 1080 });
  await expect(host.getByText(/轉碼・/)).toBeVisible({ timeout: 15_000 });
  await expectSynced(host, viewer, 15_000);
});

test("P2P：轉碼太慢（試轉 < 1.2 倍速）時改即時轉播，收看端仍有 1080P 畫面", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  // 房主端每次 flush（每個時段一次）多等 3 秒：2 秒的時段要 3 秒以上，試轉一定低於 1.2 倍速。
  await host.addInitScript(() => {
    const flush = VideoEncoder.prototype.flush;
    VideoEncoder.prototype.flush = async function (this: VideoEncoder) {
      await new Promise((r) => setTimeout(r, 3000));
      return flush.call(this);
    };
  });
  await enablePtDebug({ host, viewer });
  const invite = await hostRoom(host, "h264-2160p-aac");
  await joinAndWatch(viewer, invite, "朋友甲", { click: false }).catch(
    () => {},
  );
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await expect
    .poll(() => viewerHeight(viewer), { timeout: 30_000 })
    .toMatchObject({ live: true });
  await expect
    .poll(async () => (await viewerHeight(viewer)).height, { timeout: 20_000 })
    .toBeGreaterThan(0);
  expect((await viewerHeight(viewer)).height).toBeLessThanOrEqual(1080);
  await expect(host.getByText(/即時轉播/).first()).toBeVisible({
    timeout: 15_000,
  });
});
