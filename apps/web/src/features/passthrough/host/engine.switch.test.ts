import { describe, expect, it } from "vitest";
import { TranscodeError } from "../transcode/codec-setup";
import { PassthroughHost } from "./engine";
import {
  answerUntilConfig,
  fakeStore,
  joinViewer,
  ORIGINAL,
  probedOriginal,
  tick,
  waitFor,
} from "./engine.fallback.fixtures";
import { fixture, harness, hello } from "./peer-session.fixtures";

// 房間畫質「原片」與原片直送開關（T-152）：開關開啟才可能送原片；關閉時仍走第二層、退路是第三層。

describe("房間畫質是原片時照常走原片直送", () => {
  it("送第一層，且不試轉", async () => {
    let trials = 0;
    const host = new PassthroughHost(undefined, () => {
      trials++;
      return fakeStore({}).store;
    });
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(ORIGINAL);
      await host.setFile(fixture("hevc-aac.mkv"));
      const { h, config } = await joinViewer(host);
      expect(config).toMatchObject({ tier: "passthrough" });
      expect(probedOriginal(h.received)).toBe(true);
      expect(trials).toBe(0);
    } finally {
      host.destroy();
    }
  });

  it("收看端解不了原片 → 第二層；第二層變慢時直接第三層，不再 probe 原片", async () => {
    let created: ReturnType<typeof fakeStore> | null = null;
    const host = new PassthroughHost(undefined, () => {
      created = fakeStore({ trialSpeed: 2.5 });
      return created.store;
    });
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget(ORIGINAL);
      await host.setFile(fixture("hevc-aac.mkv"));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probeT1 = await waitFor(h.received, "probe");
      expect(probeT1.video).toContain("hev1.");
      const from1 = h.received.length;
      h.send({
        type: "probeResult",
        config: probeT1.config,
        video: false,
        audio: true,
      });
      const probeT2 = await waitFor(h.received, "probe", from1);
      expect(probeT2.video).toContain("avc1.");
      h.send({
        type: "probeResult",
        config: probeT2.config,
        video: true,
        audio: true,
      });
      const cfgT2 = await waitFor(
        h.received,
        "config",
        from1,
        (m) => m.tier === "transcode",
      );
      h.send({ type: "ready", config: cfgT2.config, epoch: 1 });
      await waitFor(h.received, "position", from1);
      expect(host.getView().tiers.viewer).toBe("transcode");

      const from2 = h.received.length;
      created!.triggerSlow();
      const cfgLive = await waitFor(
        h.received,
        "config",
        from2,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "transcode-slow" });
      expect(h.received.slice(from2).some((m) => m.type === "probe")).toBe(
        false,
      );
    } finally {
      host.destroy();
    }
  });
});

describe("T-152：原片直送開關關閉時仍走第二層轉碼，絕不送原片", () => {
  it("allowOriginal = false：即使房間畫質是原片也不 probe 原片，直接走第二層；開啟後回到第一層", async () => {
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialSpeed: 2.5 }).store,
    );
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget({ ...ORIGINAL, allowOriginal: false });
      await host.setFile(fixture("hevc-aac.mkv"));
      await tick();
      const { h, config } = await joinViewer(host);
      expect(config).toMatchObject({ tier: "transcode" });
      expect(probedOriginal(h.received)).toBe(false);
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("transcode");

      // 開啟原片直送開關後，房間畫質是原片即可走第一層。
      const from = h.received.length;
      host.setRoomTarget(ORIGINAL);
      const next = await answerUntilConfig(h, from);
      expect(next).toMatchObject({ tier: "passthrough" });
      expect(probedOriginal(h.received, from)).toBe(true);
    } finally {
      host.destroy();
    }
  });

  it("allowOriginal = false 且第二層不可用時退到第三層，絕不送原片", async () => {
    const host = new PassthroughHost(undefined, () => {
      throw new TranscodeError("encoder", "missing-api");
    });
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget({ ...ORIGINAL, allowOriginal: false });
      await host.setFile(fixture("hevc-aac.mkv"));
      const { h, config } = await joinViewer(host);
      expect(config).toMatchObject({
        tier: "live",
        reason: "transcode-encoder",
      });
      expect(probedOriginal(h.received)).toBe(false);
    } finally {
      host.destroy();
    }
  });
});
