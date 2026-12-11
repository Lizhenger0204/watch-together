import { describe, expect, it, vi } from "vitest";
import type { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { deferred } from "../../transport/p2p/test-fixtures";
import { PassthroughHost } from "./engine";
import {
  fixture,
  harness,
  hello,
  holdAfterFirstFrame,
} from "./peer-session.fixtures";

import { fakeStore, waitFor } from "./engine.fallback.fixtures";

describe("BUG-012：調低畫質後中止舊片段", () => {
  it("換片分析被暫停時調低畫質，舊 4K config 的片段立刻停送", async () => {
    const host = new PassthroughHost(undefined, () => fakeStore({}).store);
    const readBlocked = deferred<void>();
    const target = {
      targetHeight: null,
      maxBitrate: 40_000_000,
      level: "source" as const,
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
      expect(config.tier).toBe("transcode");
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
      host.setRoomTarget({ ...target, targetHeight: 1080, level: "standard" });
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
        (message) => message.tier === "transcode",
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
      const host = new PassthroughHost(undefined, () => fakeStore({}).store);
      const target = {
        targetHeight: null,
        maxBitrate: 40_000_000,
        level: "source" as const,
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
        host.setRoomTarget({
          ...target,
          targetHeight: 1080,
          level: "standard",
        });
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
            reason: "transcode-pending",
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
          (m) => m.tier === "transcode",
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
