import { expect, it } from "vitest";
import type { TranscodeStore } from "../transcode/transcode-store";
import { PassthroughHost } from "./engine";
import {
  answerUntilConfig,
  fakeStore,
  waitFor,
} from "./engine.fallback.fixtures";
import { fixture, harness, hello } from "./peer-session.fixtures";

// T-151 第二輪複審 P1（審查者重現案例）：TURN 8 Mbps 是硬上限，每次估計更新都要重查；
// init 期間跨線也不能發第二層 config；多位 TURN 同時降層時，先全部降完再分配一次。

type Store = TranscodeStore & { measuredVideoBitrate: number | null };

async function setup(
  uploadBps: number,
  trialBps: number,
  initGate?: Promise<void>,
) {
  let store!: Store;
  const host = new PassthroughHost(undefined, () => {
    store = fakeStore({ trialSpeed: 2.5 }).store as Store;
    store.measuredVideoBitrate = trialBps;
    if (initGate) {
      const init = store.init.bind(store);
      store.init = async (track) => {
        await initGate;
        return init(track);
      };
    }
    return store;
  });
  host.setUploadBps(uploadBps);
  host.setRoomTarget({
    targetHeight: 720,
    level: "standard",
    allowOriginal: true,
    maxBitrate: 4e6,
  });
  await host.setFile(fixture("h264-2160p-aac.mp4"));
  return {
    host,
    measured(bps: number) {
      store.measuredVideoBitrate = bps;
      store.onBitrate?.();
    },
  };
}

function connect(
  host: PassthroughHost,
  memberId: string,
  path: "direct" | "relay",
) {
  const h = harness(path);
  Object.defineProperty(h.link, "memberId", { value: memberId });
  host.hook.onPeerLink(h.link);
  h.send(hello);
  return h;
}

async function serve(
  host: PassthroughHost,
  memberId: string,
  path: "direct" | "relay",
) {
  const h = connect(host, memberId, path);
  const config = await answerUntilConfig(h);
  expect(config.tier).toBe("transcode");
  h.send({ type: "ready", config: config.config, epoch: 1 });
  await waitFor(h.received, "position");
  return h;
}

it("試轉 7.10 → 實測 8.15 Mbps（差 < 15%）：跨過 TURN 8 Mbps 仍立即改第三層", async () => {
  const { host, measured } = await setup(100e6, 7.1e6);
  try {
    await serve(host, "relay", "relay");
    expect(host.getView().tiers.relay).toBe("transcode");
    measured(8.15e6);
    expect(host.getView().tiers.relay).toBe("live");
    expect(host.getView().reasons.relay).toBe("relay");
  } finally {
    host.destroy();
  }
});

it("上傳 40 Mbps、兩位 TURN＋一位直連，4 → 9 Mbps：兩位 TURN 改第三層，直連留在第二層", async () => {
  const { host, measured } = await setup(40e6, 4e6);
  try {
    await serve(host, "relay1", "relay");
    await serve(host, "relay2", "relay");
    await serve(host, "direct", "direct");
    measured(9e6);
    expect(host.getView().tiers).toMatchObject({
      relay1: "live",
      relay2: "live",
      direct: "transcode",
    });
  } finally {
    host.destroy();
  }
});

it("準備 init 期間預估跨過 TURN 8 Mbps：不發第二層 config，改第三層", async () => {
  let release!: () => void;
  const initGate = new Promise<void>((r) => {
    release = r;
  });
  const { host, measured } = await setup(100e6, 4e6, initGate);
  try {
    const h = connect(host, "relay", "relay");
    const probe = await waitFor(h.received, "probe");
    h.send({
      type: "probeResult",
      config: probe.config,
      video: true,
      audio: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    measured(9e6);
    release();
    const config = await waitFor(h.received, "config");
    expect(config.tier).toBe("live");
    expect(host.getView().tiers.relay).toBe("live");
  } finally {
    release();
    host.destroy();
  }
});
