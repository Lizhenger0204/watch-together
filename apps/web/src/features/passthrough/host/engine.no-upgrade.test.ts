import { expect, it } from "vitest";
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

// T-151 第四輪複審（協調者決定）：播放中只降不升。預估回落不讓第三層的人自動回第二層，
// 等下一個重選點（改畫質、改上傳、換片、重連）；實際上傳從計時器啟動就算。

type Store = TranscodeStore & { measuredVideoBitrate: number | null };
type Harness = ReturnType<typeof harness>;

async function setup(uploadBps = 100e6, trialBps = 7.1e6) {
  let store!: Store;
  const host = new PassthroughHost(undefined, () => {
    store = Object.assign(fakeStore({ trialSpeed: 2.5 }).store, {
      measuredVideoBitrate: trialBps,
      setMaxVideoBitrate() {},
    });
    return store;
  });
  host.setUploadBps(uploadBps);
  host.setRoomTarget({
    targetHeight: 720,
    level: "standard",
    maxBitrate: 4e6,
  });
  await host.setFile(fixture("h264-2160p-aac.mp4"));
  async function position(h: Harness, offset: number) {
    const config = await answerUntilConfig(h, offset);
    expect(config.tier).toBe("transcode");
    h.send({ type: "ready", config: config.config, epoch: 1 });
    await waitFor(h.received, "position", offset);
    return config;
  }
  async function serve(id: string, path: "direct" | "relay") {
    const h = harness(path);
    Object.defineProperty(h.link, "memberId", { value: id });
    host.hook.onPeerLink(h.link);
    h.send(hello);
    await position(h, 0);
    return h;
  }
  const measure = (bps: number) => {
    store.measuredVideoBitrate = bps;
    store.onBitrate?.();
  };
  return { host, serve, position, measure };
}

const configTiers = (h: Harness) =>
  h.received.flatMap((m) => (m.type === "config" ? [m.tier] : []));
const probes = (h: Harness, from: number) =>
  h.received.slice(from).filter((m) => m.type === "probe").length;

it("影像預估在 8.30 ↔ 7.00 Mbps 間來回：經 TURN 的人只降一次、不自動升回，直連不受影響", async () => {
  const t = await setup();
  try {
    const direct = await t.serve("direct", "direct");
    const relay = await t.serve("relay", "relay");
    const directFrom = direct.received.length;
    const relayFrom = relay.received.length;
    for (let i = 0; i < 3; i++) {
      t.measure(8.3e6);
      expect(t.host.getView().tiers.relay).toBe("live");
      t.measure(7e6);
      expect(t.host.getView().tiers.relay).toBe("live");
      expect(t.host.getView().reasons.relay).toBe("relay");
    }
    expect(configTiers(relay)).toEqual(["transcode", "live"]);
    expect(probes(relay, relayFrom)).toBe(0);
    expect(t.host.getView().tiers.direct).toBe("transcode");
    expect(
      direct.received
        .slice(directFrom)
        .some((m) => m.type === "config" || m.type === "probe"),
    ).toBe(false);
  } finally {
    t.host.destroy();
  }
});

it("8.15 Mbps 高峰後長期穩定在 7.95 Mbps：維持第三層，不重新開 TURN 第二層", async () => {
  const t = await setup();
  try {
    await t.serve("direct", "direct");
    const relay = await t.serve("relay", "relay");
    t.measure(8.15e6);
    expect(t.host.getView().tiers.relay).toBe("live");
    const from = relay.received.length;
    for (let i = 0; i < 10; i++) t.measure(7.95e6 - i);
    expect(probes(relay, from)).toBe(0);
    expect(t.host.getView().reasons.relay).toBe("relay");
  } finally {
    t.host.destroy();
  }
});

it("定位失敗降到第三層的人：預估變小也不重選", async () => {
  const t = await setup();
  try {
    await t.serve("direct", "direct");
    const failed = await t.serve("failed", "direct");
    const config = await waitFor(failed.received, "config");
    failed.send({ type: "fail", config: config.config, reason: "position" });
    expect(t.host.getView().reasons.failed).toBe("fail-position");
    t.measure(5.9e6);
    expect(t.host.getView().tiers.failed).toBe("live");
    expect(t.host.getView().reasons.failed).toBe("fail-position");
  } finally {
    t.host.destroy();
  }
});

it("房主改上傳設定是重選點：因 TURN 降層、預估已回落的人重新評估並回到第二層", async () => {
  const t = await setup();
  try {
    await t.serve("direct", "direct");
    const relay = await t.serve("relay", "relay");
    t.measure(8.3e6);
    t.measure(7e6);
    expect(t.host.getView().tiers.relay).toBe("live");
    const from = relay.received.length;
    t.host.setUploadBps(90e6);
    expect(t.host.getView().tiers.relay).toBe("pending");
    await t.position(relay, from);
    expect(t.host.getView().tiers.relay).toBe("transcode");
  } finally {
    t.host.destroy();
  }
});

it("第一位收看者在計時器第一個 tick 前送完就停：實際上傳照樣顯示這段位元組", async () => {
  let now = 0;
  let tick: (() => void) | undefined;
  const host = new PassthroughHost(
    {
      ...realEnv(),
      now: () => now,
      setInterval: (task, ms) => {
        if (ms === 1000) tick = task;
        return task;
      },
      clearInterval: () => {},
    },
    () => fakeStore({}).store,
  );
  try {
    host.setRoomTarget(ORIGINAL);
    await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
    const { h, config } = await joinViewer(host);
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
    await expect.poll(() => h.data.length).toBeGreaterThan(0);
    const bytes = h.data.reduce((n, frame) => n + frame.byteLength, 0);
    now = 1000;
    tick?.();
    expect(host.getView().sentBps).toBe(bytes * 8);
  } finally {
    host.destroy();
  }
});
