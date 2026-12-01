import { describe, expect, it } from "vitest";
import type { HostMessage } from "../protocol/messages";
import type { TranscodeStore } from "../transcode/transcode-store";
import { PassthroughHost } from "./engine";
import { fixture, harness, hello } from "./peer-session.fixtures";

// 使用者決定 2026-12-01（passthrough.md §8、ADR 0007 D8）：
// 房間畫質低於片源而第二層不可用／失敗／變慢時，若收看端能解原片且預算夠，改送第一層。

async function waitFor<T extends HostMessage["type"]>(
  list: HostMessage[],
  type: T,
  from = 0,
  predicate?: (m: Extract<HostMessage, { type: T }>) => boolean,
): Promise<Extract<HostMessage, { type: T }>> {
  for (let i = 0; i < 60; i++) {
    for (let j = from; j < list.length; j++) {
      const m = list[j]!;
      if (
        m.type === type &&
        (!predicate || predicate(m as Extract<HostMessage, { type: T }>))
      )
        return m as Extract<HostMessage, { type: T }>;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${type}`);
}

function fakeStore(opts: {
  trialSpeed?: number;
  trialError?: Error;
  mime?: string;
}) {
  let slowCb: (() => void) | null = null;
  const store = {
    mime: opts.mime ?? 'video/mp4; codecs="avc1.640028"',
    tracks: () => [0, 1] as (0 | 1)[],
    size: () => 1024,
    init: async () => ({ bytes: new Uint8Array(8), pieces: ["a"] }),
    segment: async () => ({ bytes: new Uint8Array(1024), pieces: ["b"] }),
    trial: async () => {
      if (opts.trialError) throw opts.trialError;
      return opts.trialSpeed ?? 2.0;
    },
    close: () => {},
    get onTooSlow() {
      return slowCb;
    },
    set onTooSlow(cb: (() => void) | null) {
      slowCb = cb;
    },
    onRegenerate: null as (() => void) | null,
  };
  return {
    store: store as unknown as TranscodeStore,
    triggerSlow: () => slowCb?.(),
  };
}

describe("Tier 2 failure falls back to Tier 1 when below source", () => {
  it("sends Tier 1 (original) when room quality is below source, Tier 2 fails, and budget fits", async () => {
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialSpeed: 0.8 }).store,
    );
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({ targetHeight: 16, maxBitrate: 1_000 });
      await host.setFile(fixture("hevc-aac.mkv"));
      await new Promise((r) => setTimeout(r, 10));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probe = await waitFor(h.received, "probe");
      expect(probe.video).toContain("hev1.");
      h.send({
        type: "probeResult",
        config: probe.config,
        video: true,
        audio: true,
      });
      const cfg = await waitFor(h.received, "config");
      expect(cfg).toMatchObject({ tier: "passthrough" });
      h.send({ type: "ready", config: cfg.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("passthrough");
    } finally {
      host.destroy();
    }
  });

  it("drops to Tier 3 (budget) when Tier 2 fails and budget cannot fit Tier 1", async () => {
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialError: new Error("encoder-failed") }).store,
    );
    try {
      // 上傳 100 kbps 遠低於片源位元率 → 預算放不下第一層。
      host.setUploadBps(100_000);
      host.setRoomTarget({ targetHeight: 1080, maxBitrate: 8_000_000 });
      await host.setFile(fixture("h264-2160p-aac.mp4"));
      await Promise.resolve();
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probe = await waitFor(h.received, "probe");
      h.send({
        type: "probeResult",
        config: probe.config,
        video: true,
        audio: true,
      });
      const cfg = await waitFor(h.received, "config");
      expect(cfg).toMatchObject({ tier: "live", reason: "budget" });
      expect(host.getView().tiers.viewer).toBe("live");
      expect(host.getView().reasons.viewer).toBe("budget");
    } finally {
      host.destroy();
    }
  });

  it("drops to Tier 3 (codec) when Tier 2 fails and viewer cannot decode original HEVC", async () => {
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialSpeed: 0.5 }).store,
    );
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({ targetHeight: 16, maxBitrate: 1_000 });
      await host.setFile(fixture("hevc-aac.mkv"));
      await new Promise((r) => setTimeout(r, 10));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probe = await waitFor(h.received, "probe");
      h.send({
        type: "probeResult",
        config: probe.config,
        video: false,
        audio: true,
      });
      const cfg = await waitFor(h.received, "config");
      expect(cfg).toMatchObject({ tier: "live", reason: "codec" });
      expect(host.getView().reasons.viewer).toBe("codec");
    } finally {
      host.destroy();
    }
  });

  it("switches a below-source Tier 2 viewer to Tier 1 on transcode-slow", async () => {
    let created: ReturnType<typeof fakeStore> | null = null;
    const host = new PassthroughHost(undefined, () => {
      created = fakeStore({ trialSpeed: 2.5 });
      return created.store;
    });
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({ targetHeight: 16, maxBitrate: 1_000 });
      await host.setFile(fixture("hevc-aac.mkv"));
      await new Promise((r) => setTimeout(r, 10));

      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probeT2 = await waitFor(h.received, "probe");
      expect(probeT2.video).toContain("avc1.");
      h.send({
        type: "probeResult",
        config: probeT2.config,
        video: true,
        audio: true,
      });
      const cfgT2 = await waitFor(h.received, "config");
      expect(cfgT2).toMatchObject({ tier: "transcode" });
      h.send({ type: "ready", config: cfgT2.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("transcode");

      // 播放中轉碼變慢 → 改試第一層（HEVC 原片），不直接落第三層。
      const from = h.received.length;
      created!.triggerSlow();
      const probeT1 = await waitFor(h.received, "probe", from);
      expect(probeT1.video).toContain("hev1.");
      h.send({
        type: "probeResult",
        config: probeT1.config,
        video: true,
        audio: true,
      });
      const cfgT1 = await waitFor(
        h.received,
        "config",
        from,
        (m) => m.tier === "passthrough",
      );
      expect(cfgT1).toMatchObject({ tier: "passthrough" });
      h.send({ type: "ready", config: cfgT1.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      expect(host.getView().tiers.viewer).toBe("passthrough");
    } finally {
      host.destroy();
    }
  });

  it("drops directly to Tier 3 on transcode-slow when viewer already failed Tier 1 (codec)", async () => {
    let created: ReturnType<typeof fakeStore> | null = null;
    const host = new PassthroughHost(undefined, () => {
      created = fakeStore({ trialSpeed: 2.5 });
      return created.store;
    });
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({
        targetHeight: null,
        maxBitrate: 40_000_000,
        sourceBitrate: true,
      });
      await host.setFile(fixture("hevc-aac.mkv"));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probeT1 = await waitFor(h.received, "probe");
      expect(probeT1.video).toContain("hev1.");
      // 收看端解不了 HEVC → 改走第二層。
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

      // 第二層變慢：因已解不了原片，直接落第三層（transcode-slow），不再回頭 probe HEVC。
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
