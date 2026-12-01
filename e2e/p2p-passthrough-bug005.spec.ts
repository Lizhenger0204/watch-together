import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { enablePtDebug, expectSynced, joinAndWatch } from "./passthrough-room";
import { test } from "./room-pages";

// BUG-005 綜合真 Chrome E2E：
// 1. Open-GOP HEVC（帶 RASL 的 CRA）MKV：第一層播放、跳轉 CRA 與中途加入皆同步。
// 2. 影音起訖容忍度 1 秒：晚 50 ms 與短 50 ms 自動裁齊走原片直送；超過 1 秒停用並雙端顯示原因。
// 3. 上傳頻寬不足落第三層顯示原因，調高上傳頻寬自動恢復原片直送，且重新整理保留設定。

let tempDir = "";
let hevcOpenGopMkv = "";
let audioLate50msMkv = "";
let audioShort50msMkv = "";
let audioShort2sMkv = "";
let highBitrateMp4 = "";

function ffmpeg(args: string[]) {
  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    {
      stdio: "pipe",
    },
  );
}

test.beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pt-bug005-"));
  hevcOpenGopMkv = join(tempDir, "hevc-open-gop-12s.mkv");
  audioLate50msMkv = join(tempDir, "hevc-audio-late-50ms.mkv");
  audioShort50msMkv = join(tempDir, "hevc-audio-short-50ms.mkv");
  audioShort2sMkv = join(tempDir, "hevc-audio-short-2s.mkv");
  highBitrateMp4 = join(tempDir, "h264-24m-6s.mp4");

  // 1. Open-GOP HEVC（每 2 秒一個帶 RASL 的 CRA），12 秒 MKV。
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=24:duration=12",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=12",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-x265-params",
    "open-gop=1:keyint=48:min-keyint=48:scenecut=0:bframes=3:log-level=error",
    "-crf",
    "30",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    hevcOpenGopMkv,
  ]);

  // 2a. 音訊晚 50 ms 開始（≤ 1 秒，自動裁齊）。
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24:duration=10",
    "-itsoffset",
    "0.05",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=9.95",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-x265-params",
    "open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error",
    "-crf",
    "32",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    audioLate50msMkv,
  ]);

  // 2b. 音訊早 50 ms 結束（≤ 1 秒，自動裁齊）。
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24:duration=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=9.95",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-x265-params",
    "open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error",
    "-crf",
    "32",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    audioShort50msMkv,
  ]);

  // 2c. 音訊早 2 秒結束（> 1 秒，停用原片直送）。
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24:duration=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=8",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-x265-params",
    "open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error",
    "-crf",
    "32",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    audioShort2sMkv,
  ]);

  // 3. 高位元率（~24 Mbps）H.264 MP4，用來在 20 Mbps 上傳設定下觸發 budget 降層，再於 500 Mbps 恢復。
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=24:duration=8",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=8",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    "48",
    "-keyint_min",
    "48",
    "-sc_threshold",
    "0",
    "-b:v",
    "24M",
    "-minrate",
    "24M",
    "-maxrate",
    "24M",
    "-bufsize",
    "24M",
    "-x264-params",
    "nal-hrd=cbr:filler=1",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-movflags",
    "+faststart",
    highBitrateMp4,
  ]);
});

test.afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

async function startHostWithFile(
  host: Page,
  filePath: string,
  opts?: { uploadMbps?: string; passthrough?: boolean },
) {
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  if (opts?.passthrough !== false) {
    await host.getByTestId("passthrough-switch").check();
    if (opts?.uploadMbps)
      await host
        .getByTestId("passthrough-upload")
        .selectOption(opts.uploadMbps);
  }
  await host.getByLabel("選擇影片").setInputFiles(filePath);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden();
  await host.locator("video").evaluate((video: HTMLVideoElement) => {
    video.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  return code.innerText();
}

async function joinViewer(viewer: Page, invite: string, nickname: string) {
  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill(nickname);
  await submitJoin(
    viewer,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
}

test("Open-GOP HEVC（帶 RASL 的 CRA）MKV：原片直送播放、跳轉 CRA 與中途加入皆同步", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, first, second] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([host, first, second].map(observePeers));
  await enablePtDebug({ host, first, second });
  const invite = await startHostWithFile(host, hevcOpenGopMkv);

  await joinAndWatch(first, invite, "朋友甲");
  await expect(first.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, first, 15_000);

  // 跳轉到第 6.5 秒（跨過多個帶 RASL 的 CRA 入口）：5 秒內恢復同步。
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.currentTime = 6.5;
  });
  await expectSynced(host, first, 8_000);
  await expect(first.getByTestId("viewer-tier")).toHaveText("原片直送");

  // 第二位收看者於第 4.5 秒中途加入（從 CRA 入口起播）：MSE 同步且維持第一層。
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.currentTime = 4.5;
  });
  await joinAndWatch(second, invite, "朋友乙");
  await expect(second.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, second, 15_000);
});

test("影音起訖差距 ≤ 1 秒（晚 50 ms、短 50 ms）走原片直送；超過 1 秒停用並雙端顯示原因", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });

  // 1. 音訊晚 50 ms 開始 → 自動裁齊走原片直送。
  const invite = await startHostWithFile(host, audioLate50msMkv);
  await joinAndWatch(viewer, invite, "朋友甲");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送");
  await expectSynced(host, viewer, 15_000);

  // 2. 換片：音訊早 50 ms 結束 → 自動裁齊維持原片直送。
  await host.getByLabel("選擇影片").setInputFiles(audioShort50msMkv);
  await expect(host.getByText("正在分析片源…")).toBeHidden({ timeout: 15_000 });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
    void v.play().catch(() => {});
  });
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 15_000,
  });
  await expectSynced(host, viewer, 15_000);

  // 3. 換片：音訊早 2 秒結束（超過 1 秒）→ 停用原片直送，雙端顯示可讀原因。
  await host.getByLabel("選擇影片").setInputFiles(audioShort2sMkv);
  await expect(
    host.getByText(/這個片源無法原片直送（影音長度或起點差距超過 1 秒）/),
  ).toBeVisible({
    timeout: 15_000,
  });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
    void v.play().catch(() => {});
  });
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（片源不支援原片直送）",
    { timeout: 15_000 },
  );
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.srcObject instanceof MediaStream && v.videoWidth > 0,
          ),
      { timeout: 15_000 },
    )
    .toBe(true);
});

test("預算不足落第三層雙端顯示原因，調高上傳頻寬自動恢復原片直送，且重整保留上傳設定", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  // 停用第二層編碼器，確保 20 Mbps 上傳放不下 ~24 Mbps 原片時直接落第三層（budget）。
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await enablePtDebug({ host, viewer });

  const invite = await startHostWithFile(host, highBitrateMp4, {
    uploadMbps: "20",
  });
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  await panel.getByLabel("解析度").press("End");
  await panel.getByLabel("位元率").press("End");
  await host.keyboard.press("Escape");

  await joinViewer(viewer, invite, "朋友甲");

  // 預算不足（20 × 0.7 = 14 Mbps < 24 Mbps）→ 落第三層，雙端皆顯示原因。
  await expect(viewer.getByTestId("viewer-tier")).toHaveText(
    "即時轉播（房主上傳頻寬預算不足）",
    { timeout: 20_000 },
  );
  await expect(host.getByTestId("passthrough-fallback-notice")).toContainText(
    "房主上傳頻寬預算不足",
    { timeout: 15_000 },
  );
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.srcObject instanceof MediaStream && v.videoWidth > 0,
          ),
      { timeout: 15_000 },
    )
    .toBe(true);

  // 房主在直播中把上傳頻寬調高到 500 Mbps → 同一條連線自動重新選層恢復「原片直送」！
  await host.getByTestId("passthrough-upload").selectOption("500");
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expect(host.getByTestId("passthrough-fallback-notice")).toBeHidden({
    timeout: 15_000,
  });
  await expect
    .poll(
      () =>
        viewer
          .locator("video")
          .evaluate(
            (v: HTMLVideoElement) =>
              v.src.startsWith("blob:") && v.srcObject === null && !v.paused,
          ),
      { timeout: 20_000 },
    )
    .toBe(true);
  await expectSynced(host, viewer, 15_000);

  // 重新整理房主分頁：原片直送開關與 500 Mbps 上傳頻寬皆保留。
  await host.reload();
  await expect(host.getByTestId("passthrough-switch")).toBeChecked({
    timeout: 10_000,
  });
  await expect(host.getByTestId("passthrough-upload")).toHaveValue("500");
});
