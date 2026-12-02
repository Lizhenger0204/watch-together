import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

// 不經 ICE 的原片直送整合測試：同一頁面裡用 fake DataChannel 把房主引擎與收看端引擎接起來，
// 收看端用真的 MSE 播放（ADR 0007 T-142）。驗證時間軸、封裝、請求、附加與同步，與網路無關。

declare global {
  interface Window {
    pt: {
      drift(): number;
      viewerTier(): string;
      viewerHeight(): number;
      viewerTime(): number;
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
  target?: { targetHeight: number; maxBitrate: number },
) {
  await page.evaluate(
    async ({ bytes, target }) => {
      (globalThis as { __PT_DEBUG__?: boolean }).__PT_DEBUG__ = true;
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
      const host = new PassthroughHost();
      if (target) host.setRoomTarget(target);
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
        seekHost: (t) => {
          hostVideo.currentTime = t;
        },
        hostTime: () => hostVideo.currentTime,
      };
    },
    { bytes, target },
  );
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
    page.on("console", (m) => {
      if (m.text().startsWith("[pt]")) console.log(m.text());
    });
    await setup(page, fixture(name));
    await expect
      .poll(() => page.evaluate(() => window.pt.viewerTier()), {
        timeout: 15_000,
      })
      .toBe("passthrough");
    await expect
      .poll(() => page.evaluate(() => window.pt.drift()), {
        timeout: 15_000,
        intervals: [250],
      })
      .toBeLessThan(0.1);
    const duration = name.includes("30s") ? 30 : 3;
    if (duration < 10) return; // 短素材只驗首播與同步
    // 配速 ≤ 1.05 倍（BUG-006）：跳轉後要等房主走到未來入口，以附錄 C §3 的 10 秒定位期限為準。
    await page.evaluate(() => window.pt.seekHost(20));
    await expect
      .poll(() => page.evaluate(() => window.pt.drift()), {
        timeout: 10_000,
        intervals: [250],
      })
      .toBeLessThan(0.1);
    await page.evaluate(() => window.pt.seekHost(6));
    await expect
      .poll(() => page.evaluate(() => window.pt.drift()), {
        timeout: 10_000,
        intervals: [250],
      })
      .toBeLessThan(0.1);
  });
}

test("loopback 第二層：4K 片源、房間畫質 1080P → 收看端轉碼播放（videoHeight 1080）並同步", async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.on("console", (m) => {
    if (m.text().startsWith("[pt]")) console.log(m.text());
  });
  await setup(page, fixture("passthrough/h264-2160p-8s-aac.mp4"), {
    targetHeight: 1080,
    maxBitrate: 8_000_000,
  });
  await expect
    .poll(() => page.evaluate(() => window.pt.viewerTier()), {
      timeout: 20_000,
    })
    .toBe("passthrough");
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
});
