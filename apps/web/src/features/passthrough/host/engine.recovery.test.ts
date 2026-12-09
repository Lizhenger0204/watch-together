import { describe, expect, it, vi } from "vitest";
import type { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { deferred } from "../../transport/p2p/test-fixtures";
import type { HostMessage } from "../protocol/messages";
import { PassthroughHost } from "./engine";
import {
  fixture,
  harness,
  hello,
  holdAfterFirstFrame,
} from "./peer-session.fixtures";

// passthrough.md §7、附錄 B §7：
// 同一條連線落到第三層後，不因條件波動自動升級；但房主改畫質、改上傳頻寬或換片時，
// 可恢復的原因（budget、codec、no-source、relay 等）重新選層；不可恢復的原因維持第三層。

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

describe("PassthroughHost live recovery on host config changes", () => {
  it("recovers from budget live fallback when host raises uploadBps, and serves pt-data again", async () => {
    const host = new PassthroughHost();
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({
        targetHeight: null,
        level: "source",
        allowOriginal: true,
        maxBitrate: 40_000_000,
      });
      await host.setFile(fixture("h264-2160p-aac.mp4"));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);

      // 1. 先成功上第一層，建立 pt-data 頻道。
      const probe1 = await waitFor(h.received, "probe");
      h.send({
        type: "probeResult",
        config: probe1.config,
        video: true,
        audio: true,
      });
      const cfg1 = await waitFor(
        h.received,
        "config",
        0,
        (m) => m.tier === "passthrough",
      );
      h.send({ type: "ready", config: cfg1.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("passthrough");

      // 2. 調低上傳頻寬 → 落第三層（budget）。
      const afterServe = h.received.length;
      host.setUploadBps(100_000);
      const cfgLive = await waitFor(
        h.received,
        "config",
        afterServe,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "budget" });
      expect(host.getView().tiers.viewer).toBe("live");
      expect(host.getView().reasons.viewer).toBe("budget");

      // 3. 調回相同上傳頻寬 → 不重試。
      const afterLive = h.received.length;
      host.setUploadBps(100_000);
      await new Promise((r) => setTimeout(r, 20));
      expect(h.received.slice(afterLive)).toHaveLength(0);
      expect(host.getView().tiers.viewer).toBe("live");

      // 4. 調高上傳頻寬到 500 Mbps → 重新 probe 並回到第一層，且 pt-data 能再次送出資料。
      host.setUploadBps(500e6);
      const probe2 = await waitFor(h.received, "probe", afterLive);
      h.send({
        type: "probeResult",
        config: probe2.config,
        video: true,
        audio: true,
      });
      const cfg2 = await waitFor(
        h.received,
        "config",
        afterLive,
        (m) => m.tier === "passthrough",
      );
      h.send({ type: "ready", config: cfg2.config, epoch: 1 });
      await waitFor(h.received, "position", afterLive);
      expect(host.getView().tiers.viewer).toBe("passthrough");
      expect(host.getView().reasons.viewer).toBeUndefined();

      // 驗證復原後 DataSender 正常運作（不會卡在先前 fallback 留下的 stopped 狀態）。
      const dataSentBefore = h.data.length;
      h.send({
        type: "req",
        reqId: 1,
        config: cfg2.config,
        epoch: 1,
        track: 0,
        index: null,
        pieces: [0, 1],
      });
      for (let i = 0; i < 40 && h.data.length === dataSentBefore; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(h.data.length).toBeGreaterThan(dataSentBefore);
    } finally {
      host.destroy();
    }
  });

  it("recovers from no-source live fallback when host opens a valid file", async () => {
    const host = new PassthroughHost();
    try {
      host.setUploadBps(500e6);
      // 尚未選片 → no-source 落第三層。
      await host.setFile(null);
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const cfgLive = await waitFor(
        h.received,
        "config",
        0,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "no-source" });
      expect(host.getView().tiers.viewer).toBe("live");

      // 換成支援的影片 → 自動重試回到第一層。
      const from = h.received.length;
      await host.setFile(fixture("h264-aac.mp4"));
      const probe = await waitFor(h.received, "probe", from);
      h.send({
        type: "probeResult",
        config: probe.config,
        video: true,
        audio: true,
      });
      const cfg = await waitFor(
        h.received,
        "config",
        from,
        (m) => m.tier === "passthrough",
      );
      h.send({ type: "ready", config: cfg.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      expect(host.getView().tiers.viewer).toBe("passthrough");
    } finally {
      host.destroy();
    }
  });

  it("recovers from codec live fallback when host changes room quality or file", async () => {
    const host = new PassthroughHost();
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({
        targetHeight: null,
        level: "source",
        allowOriginal: true,
        maxBitrate: 40_000_000,
      });
      await host.setFile(fixture("hevc-aac.mkv"));
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probe1 = await waitFor(h.received, "probe");
      // 模擬收看端解不了 HEVC，且無 WebCodecs → 落第三層（codec）。
      h.send({
        type: "probeResult",
        config: probe1.config,
        video: false,
        audio: true,
      });
      const cfgLive = await waitFor(
        h.received,
        "config",
        0,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "codec" });

      // 換成 H.264 片源 → 重新選層，成功回到第一層。
      const from = h.received.length;
      await host.setFile(fixture("h264-aac.mp4"));
      const probe2 = await waitFor(h.received, "probe", from);
      expect(probe2.video).toContain("avc1.");
      h.send({
        type: "probeResult",
        config: probe2.config,
        video: true,
        audio: true,
      });
      const cfg2 = await waitFor(
        h.received,
        "config",
        from,
        (m) => m.tier === "passthrough",
      );
      h.send({ type: "ready", config: cfg2.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      expect(host.getView().tiers.viewer).toBe("passthrough");
    } finally {
      host.destroy();
    }
  });

  it("does NOT recover from permanent live reasons (caps, protocol, ctl-closed)", async () => {
    for (const kind of ["caps", "protocol", "ctl-closed"] as const) {
      const host = new PassthroughHost();
      try {
        host.setUploadBps(500e6);
        await host.setFile(fixture("h264-aac.mp4"));
        const h = harness("direct");
        host.hook.onPeerLink(h.link);
        if (kind === "caps") {
          h.send({
            type: "hello",
            version: 1,
            chunk: 65536,
            caps: { mse: "none", h264: true, platform: "test" },
          });
        } else if (kind === "protocol") {
          h.send(hello);
          await waitFor(h.received, "probe");
          // 重送一次 hello → protocol 錯誤。
          h.send(hello);
        } else {
          h.send(hello);
          await waitFor(h.received, "probe");
          h.viewerCtl.close();
        }
        await waitFor(h.received, "config", 0, (m) => m.tier === "live").catch(
          () => {},
        );
        expect(host.getView().tiers.viewer).toBe("live");
        const from = h.received.length;

        // 改上傳、改畫質、換片都不該重新發 probe。
        host.setUploadBps(1000e6);
        host.setRoomTarget({
          targetHeight: 1080,
          maxBitrate: 8_000_000,
          level: "source",
          allowOriginal: true,
        });
        await host.setFile(fixture("h264-2160p-aac.mp4"));
        await new Promise((r) => setTimeout(r, 20));
        expect(h.received.slice(from).some((m) => m.type === "probe")).toBe(
          false,
        );
        expect(host.getView().tiers.viewer).toBe("live");
      } finally {
        host.destroy();
      }
    }
  });

  it("records sourceIssue and exits analyzing when setFile hits an unexpected Blob error", async () => {
    const host = new PassthroughHost();
    try {
      const brokenBlob = {
        size: 1024,
        type: "video/mp4",
        slice() {
          throw new Error("disk-read-failed");
        },
      } as unknown as Blob;
      await host.setFile(brokenBlob);
      expect(host.getView().analyzing).toBe(false);
      expect(host.getView().sourceIssue).toBe("demux");

      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const cfgLive = await waitFor(
        h.received,
        "config",
        0,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "no-source" });
      expect(host.getView().reasons.viewer).toBe("no-source");
    } finally {
      host.destroy();
    }
  });

  it("does not misclassify an active viewer as budget during file-switch analysis", async () => {
    const host = new PassthroughHost();
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({
        targetHeight: null,
        level: "source",
        allowOriginal: true,
        maxBitrate: 40_000_000,
      });
      await host.setFile(fixture("h264-aac.mp4"));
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
      const cfg = await waitFor(
        h.received,
        "config",
        0,
        (m) => m.tier === "passthrough",
      );
      h.send({ type: "ready", config: cfg.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("passthrough");

      // 開始換成一個較慢解析的不支援片源：分析途中收到 aligned status 不該誤判為 budget。
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((r) => {
        releaseSlow = r;
      });
      const slowInvalid = {
        size: 64,
        type: "video/mp4",
        slice() {
          return {
            async arrayBuffer() {
              await slowGate;
              return new ArrayBuffer(64);
            },
          };
        },
      } as unknown as Blob;
      const from = h.received.length;
      const switching = host.setFile(slowInvalid);
      expect(host.getView().analyzing).toBe(true);
      h.send({
        type: "status",
        config: cfg.config,
        epoch: 1,
        presentedTime: 0.5,
        aligned: true,
        reservedBytes: 0,
        receivedBytes: 1024,
        appendedBytes: 1024,
        aheadBytes: 0,
        aheadSeconds: 1,
        buffered: { video: [[0, 2]], audio: [[0, 2]] },
        state: "playing",
        driftMs: 0,
        seekId: 0,
        lagMs: 0,
        readyWaitId: null,
        nextIndex: { video: 1, audio: 1 },
      });
      expect(host.getView().tiers.viewer).toBe("passthrough");

      // 分析結束並失敗 → 應以 no-source 降層（而非 budget）。
      releaseSlow();
      await switching;
      const cfgLive = await waitFor(
        h.received,
        "config",
        from,
        (m) => m.tier === "live",
      );
      expect(cfgLive).toMatchObject({ tier: "live", reason: "no-source" });
      expect(host.getView().reasons.viewer).toBe("no-source");
    } finally {
      host.destroy();
    }
  });

  it("換片分析被暫停時調低畫質，舊 4K config 的片段立刻停送", async () => {
    const host = new PassthroughHost();
    const readBlocked = deferred<void>();
    const target = {
      targetHeight: null,
      maxBitrate: 40_000_000,
      level: "source" as const,
      allowOriginal: true,
    };
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget(target);
      await host.setFile(fixture("passthrough/h264-2160p-40s-aac.mp4"));
      const h = harness("direct");
      const open = vi.spyOn(h.link, "openData");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const probe = await waitFor(h.received, "probe");
      h.send({
        type: "probeResult",
        config: probe.config,
        video: true,
        audio: true,
      });
      const config = await waitFor(h.received, "config");
      expect(config.tier).toBe("passthrough");
      h.send({ type: "ready", config: config.config, epoch: 1 });
      const position = await waitFor(h.received, "position");
      await waitFor(
        h.received,
        "seg",
        0,
        (message) => message.index === position.entry,
      );
      const channel = open.mock.results[0]!.value;
      expect(channel.readyState).toBe("open");

      const file = fixture("h264-gop2-30s-aac.mp4");
      const slice = file.slice.bind(file);
      vi.spyOn(file, "slice").mockImplementation((...args) => {
        const chunk = slice(...args);
        const read = chunk.arrayBuffer.bind(chunk);
        vi.spyOn(chunk, "arrayBuffer").mockImplementation(async () => {
          await readBlocked.promise;
          return read();
        });
        return chunk;
      });
      const switching = host.setFile(file);
      expect(host.getView().analyzing).toBe(true);
      const before = h.data.reduce((sum, frame) => sum + frame.byteLength, 0);
      const from = h.received.length;
      host.setRoomTarget({ ...target, targetHeight: 1080 });
      h.send({
        type: "req",
        reqId: 1,
        config: config.config,
        epoch: 1,
        index: position.entry,
        track: 0,
        pieces: [0, 1],
      });
      await vi.waitFor(() =>
        expect(channel.readyState === "closed" || h.data.length > 0).toBe(true),
      );
      expect(h.data.reduce((sum, frame) => sum + frame.byteLength, 0)).toBe(
        before,
      );
      expect(channel.readyState).toBe("closed");
      expect(h.received.slice(from)).toContainEqual(
        expect.objectContaining({
          type: "config",
          tier: "live",
          reason: "room-quality",
        }),
      );
      expect(
        h.received.slice(from).some((message) => message.type === "probe"),
      ).toBe(false);

      readBlocked.resolve();
      await switching;
      const newProbe = await waitFor(h.received, "probe", from);
      expect(newProbe.config).not.toBe(config.config);
      h.send({
        type: "probeResult",
        config: newProbe.config,
        video: true,
        audio: true,
      });
      const next = await waitFor(
        h.received,
        "config",
        from,
        (message) => message.tier === "passthrough",
      );
      h.send({ type: "ready", config: next.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      readBlocked.resolve();
      host.destroy();
    }
  });

  it.each([false, true])(
    "新片在探測或已 ready（%s）時調低畫質，舊 4K 半塊停止送出",
    async (ready) => {
      const host = new PassthroughHost();
      const target = {
        targetHeight: null,
        maxBitrate: 40_000_000,
        level: "source" as const,
        allowOriginal: true,
      };
      try {
        host.setUploadBps(500e6);
        host.setRoomTarget(target);
        await host.setFile(fixture("passthrough/h264-2160p-40s-aac.mp4"));
        const h = harness("direct");
        const open = vi.spyOn(h.link, "openData");
        host.hook.onPeerLink(h.link);
        h.send({ ...hello, chunk: 128 });
        const first = await waitFor(h.received, "probe");
        h.send({
          type: "probeResult",
          config: first.config,
          video: true,
          audio: true,
        });
        await waitFor(h.received, "config");
        h.send({ type: "ready", config: first.config, epoch: 1 });
        const position = await waitFor(h.received, "position");
        await waitFor(
          h.received,
          "seg",
          0,
          (message) => message.index === position.entry,
        );
        const channel = open.mock.results[0]!.value as FakeRtcDataChannel;
        const release = holdAfterFirstFrame(channel);
        h.send({
          type: "req",
          reqId: 1,
          config: first.config,
          epoch: 1,
          index: position.entry,
          track: 0,
          pieces: [0, 1],
        });
        await vi.waitFor(() => expect(h.data).toHaveLength(1));

        const from = h.received.length;
        await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
        const replacement = await waitFor(h.received, "probe", from);
        expect(replacement.config).not.toBe(first.config);
        if (ready) {
          h.send({
            type: "probeResult",
            config: replacement.config,
            video: true,
            audio: true,
          });
          await waitFor(h.received, "config", from);
          h.send({ type: "ready", config: replacement.config, epoch: 1 });
          await waitFor(h.received, "position", from);
          expect(open).toHaveBeenCalledTimes(1);
        }
        const changedAt = h.received.length;
        host.setRoomTarget({ ...target, targetHeight: 1080 });
        release();
        await vi.waitFor(() =>
          expect(channel.readyState === "closed" || h.data.length > 1).toBe(
            true,
          ),
        );
        expect(h.data).toHaveLength(1);
        expect(channel.readyState).toBe("closed");
        expect(h.received.slice(changedAt)).toContainEqual(
          expect.objectContaining({
            type: "config",
            tier: "live",
            reason: "room-quality",
          }),
        );
        const retry = await waitFor(h.received, "probe", changedAt);
        h.send({
          type: "probeResult",
          config: retry.config,
          video: true,
          audio: true,
        });
        const next = await waitFor(
          h.received,
          "config",
          changedAt,
          (m) => m.tier === "passthrough",
        );
        h.send({ type: "ready", config: next.config, epoch: 1 });
        await waitFor(h.received, "position", changedAt);
        expect(open).toHaveBeenCalledTimes(2);
      } finally {
        host.destroy();
      }
    },
  );
});
