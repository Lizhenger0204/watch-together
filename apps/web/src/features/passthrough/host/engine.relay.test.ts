import { describe, expect, it } from "vitest";
import { configMessages } from "./config-message";
import { PassthroughHost } from "./engine";
import { fixture, harness, hello, source } from "./peer-session.fixtures";

// ADR 0007 附錄 H（T-148）：房主成員列表的「中繼・… {解析度}」與 config 的畫質欄位。
describe("relay hints on the host", () => {
  it("marks a relayed tier-3 viewer with the sent resolution and clears it when the path is direct", async () => {
    const host = new PassthroughHost();
    try {
      host.setRoomTarget({ targetHeight: 1080, maxBitrate: 25_000_000 });
      await host.setFile(fixture("h264-2160p-aac.mp4"));
      const h = harness("relay");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      // 第二層不可用時改試原片；probe 通過後因路徑為 relay 落到第三層。
      const probe = h.received.at(-1);
      expect(probe).toMatchObject({ type: "probe" });
      if (probe?.type === "probe") {
        h.send({
          type: "probeResult",
          config: probe.config,
          video: true,
          audio: true,
        });
      }
      expect(h.received.at(-1)).toMatchObject({
        type: "config",
        tier: "live",
        reason: "relay",
      });
      expect(host.getView().relayed).toEqual({ viewer: "1080P" });
      h.setPath("direct");
      expect(host.getView().relayed).toEqual({});
    } finally {
      host.destroy();
    }
  });

  it("tells the viewer the sent height and video bitrate in config", async () => {
    const original = await source();
    const [config] = configMessages(original, 65536, [
      { bytes: new Uint8Array(1), pieces: ["a"] },
      { bytes: new Uint8Array(1), pieces: ["b"] },
    ] as never);
    const entry = original.model.video.entry;
    expect(config).toMatchObject({
      height: entry.kind === "video" ? entry.height : -1,
    });
    expect(config).not.toHaveProperty("videoBitrate");
    const [transcoded] = configMessages(
      {
        ...original,
        tier: "transcode",
        videoHeight: 720,
        videoBitrate: 4_000_000,
      },
      65536,
      [
        { bytes: new Uint8Array(1), pieces: ["a"] },
        { bytes: new Uint8Array(1), pieces: ["b"] },
      ] as never,
    );
    expect(transcoded).toMatchObject({ height: 720, videoBitrate: 4_000_000 });
  });
});
