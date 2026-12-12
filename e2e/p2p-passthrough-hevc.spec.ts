import { expect } from "@playwright/test";
import { expectPlaying } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";
import { fixture } from "./source-media";

test("HEVC 試轉後段首及片尾漏格，收看端仍連續播放轉碼影像", async ({
  newRoomPage,
}, testInfo) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  for (const page of [host, viewer]) {
    page.on("pageerror", (error) => {
      throw error;
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      // submitJoin 會重試入房限流，仍須成功入房才能驗證轉碼播放。
      const joinRetry =
        page === viewer &&
        message.location().url.endsWith("/api/rooms/join") &&
        /\b429\b/.test(message.text());
      if (!joinRetry) throw new Error(message.text());
    });
  }
  await enablePtDebug({ host });
  const missing: Promise<unknown>[] = [];
  host.on("console", (message) => {
    if (message.text().startsWith("[pt] decoder-missing-frames "))
      missing.push(message.args()[2]!.jsonValue());
  });
  const trial = host.waitForEvent("console", {
    predicate: (message) =>
      /^\[pt\] transcode (trial|issue) /.test(message.text()),
  });
  const invite = await hostRoom(
    host,
    {
      localPath: fixture("hevc-partial-output.mp4"),
      quality: { height: "1080P", level: "最低", fps: "30 FPS" },
      startPaused: true,
    },
    async () => {
      expect((await trial).text()).toContain("[pt] transcode trial ");
      await host.screenshot({ path: testInfo.outputPath("host-trial.png") });
    },
  );
  await joinAndWatch(viewer, invite, "朋友甲", { click: false });
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expect
    .poll(
      async () =>
        viewer.locator("video").evaluate((video: HTMLVideoElement) => ({
          reachedTail: video.currentTime > 10.5,
          ranges: video.buffered.length,
          reachesEnd: video.buffered.length > 0 && video.buffered.end(0) > 11.9,
          height: video.videoHeight,
        })),
      { timeout: 25_000 },
    )
    .toEqual({ reachedTail: true, ranges: 1, reachesEnd: true, height: 180 });
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expect(host.getByTestId("passthrough-transcode-issue")).toHaveCount(0);
  expect(await Promise.all(missing)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        index: 3,
        received: 22,
        expected: 24,
        completion: "boundary",
      }),
      expect.objectContaining({
        index: 5,
        received: 23,
        expected: 24,
        completion: "flush",
      }),
    ]),
  );
  await viewer.screenshot({ path: testInfo.outputPath("viewer-tail.png") });
});

// BUG-013 第四次：GOP 最後一格（單獨的 P）因 2 秒上限自成一段，下一個樣本就是 IDR。
// 只餵到下一段結尾時，解碼器依重排序延遲留著當段最後一格；要多餵到 IDR 才吐出。
test("HEVC 下一段只有入口前一格時，多餵樣本收齊當段，收看端全程轉碼且不漏格", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  for (const page of [host, viewer])
    page.on("pageerror", (error) => {
      throw error;
    });
  await enablePtDebug({ host });
  const problems: string[] = [];
  host.on("console", (message) => {
    if (/^\[pt\] (decoder-|transcode issue )/.test(message.text()))
      problems.push(message.text());
  });
  const trial = host.waitForEvent("console", {
    predicate: (message) =>
      /^\[pt\] transcode (trial|issue) /.test(message.text()),
  });
  const invite = await hostRoom(
    host,
    {
      localPath: fixture("hevc-lone-tail.mkv"),
      quality: { height: "1080P", level: "最低", fps: "30 FPS" },
      startPaused: true,
    },
    async () => {
      expect((await trial).text()).toContain("[pt] transcode trial ");
    },
  );
  await joinAndWatch(viewer, invite, "朋友甲", { click: false });
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expect
    .poll(
      () =>
        viewer.locator("video").evaluate((video: HTMLVideoElement) => ({
          reachedTail: video.currentTime > 3.5,
          ranges: video.buffered.length,
          height: video.videoHeight,
        })),
      { timeout: 25_000 },
    )
    .toEqual({ reachedTail: true, ranges: 1, height: 180 });
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
  await expect(host.getByTestId("passthrough-transcode-issue")).toHaveCount(0);
  expect(problems).toEqual([]);
});

// BUG-013：用 BUG013_HEVC_FILE 指定本機 4K HEVC＋AAC 片源，建議至少 12 秒。素材不進版控。
const localPath = process.env.BUG013_HEVC_FILE;

for (const height of [2160, 1080]) {
  test(`4K HEVC → ${height}P：收看端持續播放第二層轉碼`, async ({
    newRoomPage,
  }, testInfo) => {
    test.skip(!localPath, "以 BUG013_HEVC_FILE 指定本機 4K HEVC＋AAC 片源");
    test.setTimeout(120_000);

    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    const errors: string[] = [];
    for (const page of [host, viewer])
      page.on("pageerror", (error) => errors.push(error.message));
    await enablePtDebug({ host, viewer });
    const trial = host.waitForEvent("console", {
      predicate: (message) =>
        /^\[pt\] transcode (trial|issue) /.test(message.text()),
    });

    const invite = await hostRoom(
      host,
      {
        localPath: localPath!,
        quality: { height: `${height}P`, level: "超高畫質", fps: "原片" },
        startPaused: true,
      },
      async () => {
        expect(
          await host
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.videoHeight),
        ).toBe(2160);
        const diagnostic = (await trial).text();
        await testInfo.attach("試轉診斷", {
          body: diagnostic,
          contentType: "text/plain",
        });
        expect(diagnostic).toContain("[pt] transcode trial ");
        expect(diagnostic).toContain(
          `3840x2160→${height === 2160 ? 3840 : 1920}x${height}`,
        );
        await expect(
          host.getByTestId("passthrough-transcode-issue"),
        ).toHaveCount(0);
      },
    );

    // 等收看端接上 MSE，再用房主的播放鍵建立可重複的播放起點。
    await joinAndWatch(viewer, invite, "朋友甲", { click: false });
    await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
    await host.getByRole("button", { name: "播放", exact: true }).click();
    await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼");
    await expect
      .poll(() =>
        viewer
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.videoHeight),
      )
      .toBe(height);
    await expectPlaying(viewer);
    expect(errors).toEqual([]);
    await viewer.screenshot({ path: testInfo.outputPath("viewer.png") });
  });
}
