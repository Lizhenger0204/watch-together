import { expect, it, vi } from "vitest";
import type { TranscodeStore } from "../transcode/transcode-store";
import { PassthroughHost } from "./engine";
import { realEnv } from "./engine-view";
import {
  answerUntilConfig,
  fakeStore,
  joinViewer,
  ORIGINAL,
  waitFor,
} from "./engine.fallback.fixtures";
import { fixture, harness, hello } from "./peer-session.fixtures";

// T-151 第三輪複審（審查者重現案例）：15% 的比較基準是最後一次實際分配用的估計；試轉期間改上傳頻寬時，
// 第一份第二層設定用當下的安全上限；實際上傳要算到兩次取樣之間開了又關的頻道。

type Store = TranscodeStore & { measuredVideoBitrate: number | null };

function connect(host: PassthroughHost, memberId: string) {
  const h = harness("direct");
  Object.defineProperty(h.link, "memberId", { value: memberId });
  host.hook.onPeerLink(h.link);
  h.send(hello);
  return h;
}

async function serve(host: PassthroughHost, memberId: string) {
  const h = connect(host, memberId);
  const config = await answerUntilConfig(h);
  expect(config.tier).toBe("transcode");
  h.send({ type: "ready", config: config.config, epoch: 1 });
  await waitFor(h.received, "position");
}

it("逐段小幅上升（每段 < 15%）累積超過上次分配 15%：重新分配，放不下的第二位改第三層", async () => {
  let store!: Store;
  const host = new PassthroughHost(undefined, () => {
    store = fakeStore({ trialSpeed: 2.5 }).store as Store;
    store.measuredVideoBitrate = 4e6;
    return store;
  });
  const measured = (bps: number) => {
    store.measuredVideoBitrate = bps;
    store.onBitrate?.();
  };
  try {
    // 上傳 20 Mbps：門檻 0.8 × 0.7 × 20 = 11.2 Mbps；兩人各預留 1.1 ×（影像＋音軌）。
    host.setUploadBps(20e6);
    host.setRoomTarget({
      targetHeight: 720,
      level: "standard",
      maxBitrate: 4e6,
    });
    await host.setFile(fixture("h264-2160p-aac.mp4"));
    await serve(host, "first");
    await serve(host, "second");
    // 4.0 → 4.5（+12.5%，不分配；兩人 9.9 Mbps＋音軌仍放得下）。
    measured(4.5e6);
    expect(host.getView().tiers).toMatchObject({
      first: "transcode",
      second: "transcode",
    });
    // 4.5 → 5.1 只差 13%，但比上次分配用的 4.0 高 27.5%：要重新分配；兩人 > 11.2 Mbps，第二位改第三層。
    measured(5.1e6);
    expect(host.getView().tiers).toMatchObject({
      first: "transcode",
      second: "live",
    });
    expect(host.getView().reasons.second).toBe("budget");
  } finally {
    host.destroy();
  }
});

it("試轉期間把上傳從 100 改成 20 Mbps：第一份第二層設定用新的安全上限，唯一的直連留在第二層", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const host = new PassthroughHost(undefined, () => {
    const store = fakeStore({ trialSpeed: 2.5, gate }).store as Store;
    store.measuredVideoBitrate = 9e6;
    store.setMaxVideoBitrate = () => {};
    return store;
  });
  try {
    host.setRoomTarget({
      targetHeight: 2160,
      level: "standard",
      maxBitrate: 20e6,
    });
    await host.setFile(fixture("h264-2160p-aac.mp4"));
    host.setUploadBps(20e6);
    release();
    const h = connect(host, "direct");
    const config = await answerUntilConfig(h);
    expect(config.tier).toBe("transcode");
    // 20 Mbps × 0.7 × 0.8 ÷ 1.1 ≈ 10.18 Mbps 扣掉音軌，不是試轉開始時 100 Mbps 的上限。
    expect(config.videoBitrate).toBeLessThan(10_200_000);
  } finally {
    release();
    host.destroy();
  }
});

it("兩次取樣之間開了又關的資料頻道：已交給頻道的轉碼片段照樣算進實際上傳", async () => {
  let now = 0;
  const ticks: (() => void)[] = [];
  const host = new PassthroughHost(
    {
      ...realEnv(),
      now: () => now,
      setInterval: (tick, ms) => {
        if (ms === 1000) ticks.push(tick);
        return tick;
      },
      clearInterval: () => {},
    },
    () => fakeStore({}).store,
  );
  try {
    host.setRoomTarget(ORIGINAL);
    await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
    const keeper = harness();
    Object.defineProperty(keeper.link, "memberId", { value: "keeper" });
    host.hook.onPeerLink(keeper.link);
    ticks.forEach((tick) => tick()); // 起點
    const { h, config } = await joinViewer(host);
    expect(config.tier).toBe("transcode");
    h.send({ type: "ready", config: config.config, epoch: 1 });
    const position = await waitFor(h.received, "position");
    for (const [reqId, index] of [null, position.entry].entries())
      h.send({
        type: "req",
        reqId: reqId + 1,
        config: config.config,
        epoch: 1,
        index,
        track: 0,
        pieces: [0, 1],
      });
    await vi.waitFor(() => expect(h.data.length).toBeGreaterThan(0));
    h.send({ type: "fail", config: config.config, reason: "position" });
    expect(host.getView().tiers.viewer).toBe("live");
    now = 1000;
    ticks.forEach((tick) => tick());
    expect(host.getView().sentBps).toBeGreaterThan(0);
  } finally {
    host.destroy();
  }
});
