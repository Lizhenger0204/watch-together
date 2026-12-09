import { expect } from "@playwright/test";
import { expectPlaying } from "./p2p-media";
import { enablePtDebug, hostRoom, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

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
