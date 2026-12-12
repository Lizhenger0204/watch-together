import { describe, expect, it } from "vitest";
import type { TranscodeStore } from "../transcode/transcode-store";
import { PassthroughHost } from "./engine";
import {
  answerUntilConfig,
  BELOW,
  fakeStore,
  waitFor,
} from "./engine.fallback.fixtures";
import { fixture, harness, hello } from "./peer-session.fixtures";

// T-151 審查 P1：第二層的預估位元率不能停在片頭試轉值。試轉量到 4 Mbps（T-154 起測試片的等級上限
// ＝原片 × 45% 遠低於此，預估取兩者較大值）⇒ 預估 4 Mbps；之後畫面變難壓、實測 9 Mbps 時，預估要跟上，
// 經 TURN 的人（上限 8 Mbps）改第三層，直連的人依新預留重新分配。

type Store = TranscodeStore & {
  measuredVideoBitrate: number | null;
  onBitrate: (() => void) | null;
};

function hostWithStore() {
  let store: Store | null = null;
  const host = new PassthroughHost(undefined, () => {
    store = fakeStore({ trialSpeed: 2.5 }).store as Store;
    store.measuredVideoBitrate = 4_000_000;
    return store;
  });
  return { host, store: () => store! };
}

async function serve(host: PassthroughHost, path: "direct" | "relay") {
  const h = harness(path);
  host.hook.onPeerLink(h.link);
  h.send(hello);
  const config = await answerUntilConfig(h);
  expect(config).toMatchObject({ tier: "transcode", videoBitrate: 4_000_000 });
  h.send({ type: "ready", config: config.config, epoch: 1 });
  await waitFor(h.received, "position");
  return h;
}

/** 轉碼倉庫回報新的一段：最近幾段的影像實測位元率變成 `bps`。 */
function measured(store: Store, bps: number) {
  store.measuredVideoBitrate = bps;
  store.onBitrate?.();
}

describe("第二層預估位元率在播放中依實測更新（T-151 審查 P1）", () => {
  it("經 TURN：實測升到 9 Mbps（> 8 Mbps）就改第三層，不再以 4 Mbps 配速", async () => {
    const { host, store } = hostWithStore();
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("hevc-aac.mkv"));
      const h = await serve(host, "relay");
      expect(host.getView().tiers.viewer).toBe("transcode");

      // 小幅變動（< 15%）只就地更新預估、不重新分配（仍在 8 Mbps 以內，留在第二層）。
      measured(store(), 4_400_000);
      const from = h.received.length;
      measured(store(), 9_000_000);
      const live = await waitFor(
        h.received,
        "config",
        from,
        (m) => m.tier === "live",
      );
      expect(live).toMatchObject({ tier: "live", reason: "relay" });
      expect(host.getView().tiers.viewer).toBe("live");
    } finally {
      host.destroy();
    }
  });

  it("直連兩人：實測升高後預留放不下第二位，第二位改第三層；第一位留在第二層", async () => {
    const { host, store } = hostWithStore();
    try {
      // B = 30 × 0.7 = 21、放人門檻 0.8B = 16.8 Mbps；4 Mbps 時兩人都放得下，9 Mbps 時只放得下一人。
      host.setUploadBps(30e6);
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("hevc-aac.mkv"));
      const first = await serve(host, "direct");
      const second = await serve(host, "direct");
      const from = [first.received.length, second.received.length] as const;
      measured(store(), 9_000_000);
      await waitFor(
        second.received,
        "config",
        from[1],
        (m) => m.tier === "live",
      );
      expect(
        first.received.slice(from[0]).some((m) => m.type === "config"),
      ).toBe(false);
    } finally {
      host.destroy();
    }
  });
});
