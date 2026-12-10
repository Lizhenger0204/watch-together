import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

// 不經 ICE 的原片直送整合測試：同一頁面裡用 fake DataChannel 把房主引擎與收看端引擎接起來，
// 收看端用真的 MSE 播放（ADR 0007 T-142）。驗證時間軸、封裝、請求、附加與同步，與網路無關。

type ViewerFrame = {
  seq: number;
  mediaTime: number;
  hostTime: number;
  drift: number;
  ahead: number;
  end: number;
};

declare global {
  interface Window {
    pt: {
      drift(): number;
      viewerTier(): string;
      viewerHeight(): number;
      viewerTime(): number;
      viewerFrame(): ViewerFrame;
      seekFrame(): ViewerFrame | null;
      seekHost(t: number): void;
      hostTime(): number;
    };
  }
}

const fixture = (name: string) => [
  ...readFileSync(
    fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
  ),
];

async function setup(
  page: Page,
  bytes: number[],
  target?: {
    targetHeight: number;
    maxBitrate: number;
    level: "low" | "standard" | "high" | "ultra" | "source";
  },
) {
  await page.evaluate(
    async ({ bytes, target }) => {
      // 由 vite 開發伺服器直接提供原始碼模組。
      const load = (path: string) => import(/* @vite-ignore */ path);
      const { PassthroughHost } = (await load(
        "/src/features/passthrough/host/engine.ts",
      )) as typeof import("../apps/web/src/features/passthrough/host/engine");
      const { PassthroughViewer } = (await load(
        "/src/features/passthrough/viewer/engine.ts",
      )) as typeof import("../apps/web/src/features/passthrough/viewer/engine");
      const { FakeRtcDataChannel, linkFakeChannels } = (await load(
        "/src/features/transport/common/data-channel-fake.ts",
      )) as typeof import("../apps/web/src/features/transport/common/data-channel-fake");
      const blob = new Blob([new Uint8Array(bytes)]);
      const hostVideo = document.createElement("video");
      const viewerVideo = document.createElement("video");
      hostVideo.muted = viewerVideo.muted = true;
      hostVideo.loop = true;
      document.body.append(hostVideo, viewerVideo);
      hostVideo.src = URL.createObjectURL(blob);
      await hostVideo.play();
      const latestFrame: ViewerFrame = {
        seq: 0,
        mediaTime: 0,
        hostTime: 0,
        drift: Infinity,
        ahead: 0,
        end: 0,
      };
      let seekTarget: number | null = null;
      let seekFrame: ViewerFrame | null = null;
      const onFrame = (_now: number, meta: { mediaTime: number }) => {
        viewerVideo.requestVideoFrameCallback(onFrame);
        if (getComputedStyle(viewerVideo).opacity === "0") return;
        const hostTime = hostVideo.currentTime;
        const buffered = viewerVideo.buffered;
        let ahead = 0;
        for (let i = 0; i < buffered.length; i++) {
          if (
            buffered.start(i) <= meta.mediaTime + 0.001 &&
            meta.mediaTime < buffered.end(i)
          ) {
            ahead = buffered.end(i) - meta.mediaTime;
            break;
          }
        }
        latestFrame.ahead = ahead;
        latestFrame.end = hostVideo.duration;
        latestFrame.seq++;
        latestFrame.mediaTime = meta.mediaTime;
        latestFrame.hostTime = hostTime;
        latestFrame.drift = Math.abs(meta.mediaTime - hostTime);
        if (
          seekTarget !== null &&
          meta.mediaTime >= seekTarget - 0.5 &&
          meta.mediaTime <= seekTarget + 8 &&
          latestFrame.drift < 0.1
        ) {
          seekFrame = { ...latestFrame };
          seekTarget = null;
        }
      };
      viewerVideo.requestVideoFrameCallback(onFrame);
      const host = new PassthroughHost();
      host.setRoomTarget(
        target ?? { targetHeight: null, maxBitrate: 8e6, level: "standard" },
      );
      host.attachVideo(hostVideo);
      await host.setFile(blob);
      const viewer = new PassthroughViewer();
      viewer.selfId = "viewer";
      viewer.attachVideo(viewerVideo);
      viewer.setArmed(true);
      const hostLife = new AbortController();
      const viewerLife = new AbortController();
      const viewerChannels: InstanceType<typeof FakeRtcDataChannel>[] = [];
      const viewerHandlers = new Set<(c: unknown) => void>();
      const deliver = (c: InstanceType<typeof FakeRtcDataChannel>) => {
        viewerChannels.push(c);
        for (const h of viewerHandlers) h(c);
      };
      const hostCtl = new FakeRtcDataChannel("pt-ctl");
      const viewerCtl = new FakeRtcDataChannel("pt-ctl");
      let paused = false;
      host.hook.onPeerLink({
        memberId: "viewer",
        control: hostCtl,
        openData() {
          const h = new FakeRtcDataChannel("pt-data");
          const v = new FakeRtcDataChannel("pt-data");
          v.binaryType = "arraybuffer";
          deliver(v);
          linkFakeChannels(h, v);
          return h;
        },
        async setMediaPaused(p: boolean) {
          paused = p;
        },
        get mediaPaused() {
          return paused;
        },
        sctpMaxMessageSize: 262144,
        getStats: async () => new Map() as unknown as RTCStatsReport,
        path: () => "direct" as const,
        onPathChange: () => () => {},
        closed: hostLife.signal,
      });
      viewer.hook.onPeerLink({
        hostId: "host",
        onDataChannel(handler: (c: never) => void) {
          viewerHandlers.add(handler as (c: unknown) => void);
          for (const c of viewerChannels) handler(c as never);
          return () => viewerHandlers.delete(handler as (c: unknown) => void);
        },
        sctpMaxMessageSize: 262144,
        getStats: async () => new Map() as unknown as RTCStatsReport,
        path: () => "direct" as const,
        onPathChange: () => () => {},
        closed: viewerLife.signal,
      });
      deliver(viewerCtl);
      linkFakeChannels(hostCtl, viewerCtl);
      window.pt = {
        drift: () => Math.abs(viewerVideo.currentTime - hostVideo.currentTime),
        viewerTier: () => viewer.getTier(),
        viewerHeight: () => viewerVideo.videoHeight,
        viewerTime: () => viewerVideo.currentTime,
        viewerFrame: () => ({ ...latestFrame }),
        seekFrame: () => seekFrame,
        seekHost: (t) => {
          seekTarget = t;
          seekFrame = null;
          hostVideo.currentTime = t;
        },
        hostTime: () => hostVideo.currentTime,
      };
    },
    { bytes, target },
  );
}

/** 跳轉驗收：以跳轉後 `requestVideoFrameCallback` 回報的新影格為準，確認到達目標區間、同步並持續前進。 */
async function expectSeekFrameSynced(page: Page, target: number) {
  await page.evaluate((t) => window.pt.seekHost(t), target);
  // 1. 記錄落點首次可見的影格，後續補滿也不會掩蓋過早出畫。
  await expect
    .poll(() => page.evaluate(() => window.pt.seekFrame()), {
      timeout: 10_000,
      intervals: [200],
    })
    .not.toBeNull();
  const landed = (await page.evaluate(() => window.pt.seekFrame()))!;
  expect(
    landed.ahead,
    `跳轉至 ${target} 秒的首格 ${JSON.stringify(landed)}`,
  ).toBeGreaterThanOrEqual(Math.min(4, landed.end - landed.mediaTime) - 0.5);
  // 2. 確認畫面持續前進並維持同步（不是停在單一影格上）。
  await expect
    .poll(
      async () => {
        const f = await page.evaluate(() => window.pt.viewerFrame());
        return (
          f.seq > landed.seq &&
          f.mediaTime >= landed.mediaTime + 0.5 &&
          f.drift < 0.15
        );
      },
      { timeout: 5_000, intervals: [200] },
    )
    .toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

for (const name of [
  "h264-gop2-30s-aac.mp4",
  "passthrough/h264-vfr-bframes-aac.mkv",
]) {
  test(`loopback：${name} 以 MSE 播放並與房主同步，往前／往回跳轉都恢復`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await setup(page, fixture(name));
    await expect
      .poll(() => page.evaluate(() => window.pt.viewerTier()), {
        timeout: 15_000,
      })
      .toBe("transcode");
    await expect
      .poll(
        async () => {
          const f = await page.evaluate(() => window.pt.viewerFrame());
          return f.seq > 0 && f.drift < 0.1;
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true);
    const duration = name.includes("30s") ? 30 : 3;
    if (duration < 10) return; // 短素材只驗首播與同步
    // 雙水位配速（BUG-006）：跳轉後等 4 秒起播緩衝，以跳轉後的新影格確認到達目標區間、同步並繼續前進。
    await expectSeekFrameSynced(page, 20);
    await expectSeekFrameSynced(page, 6);
  });
}

test("loopback 第二層：4K 片源、房間畫質 1080P → 收看端轉碼播放（videoHeight 1080）並同步", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await setup(page, fixture("passthrough/h264-2160p-8s-aac.mp4"), {
    targetHeight: 1080,
    maxBitrate: 8_000_000,
    level: "standard",
  });
  await expect
    .poll(() => page.evaluate(() => window.pt.viewerTier()), {
      timeout: 20_000,
    })
    .toBe("transcode");
  await expect
    .poll(() => page.evaluate(() => window.pt.viewerHeight()), {
      timeout: 20_000,
    })
    .toBe(1080);
  await expect
    .poll(
      () =>
        page.evaluate(
          () => window.pt.viewerTime() > 5.5 && window.pt.drift() < 0.1,
        ),
      {
        timeout: 20_000,
        intervals: [250],
      },
    )
    .toBe(true);
  const metrics = await page.evaluate(() => ({
    height: window.pt.viewerHeight(),
    time: window.pt.viewerTime(),
    drift: window.pt.drift(),
    frames: window.pt.viewerFrame().seq,
  }));
  console.log(JSON.stringify(metrics));
});
