import { describe, expect, it, vi } from "vitest";
import type { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { deferred } from "../../transport/p2p/test-fixtures";
import { decodeFrame, PieceAssembler } from "../protocol/frame";
import { TranscodeError } from "../transcode/codec-setup";
import { PassthroughHost } from "./engine";
import {
  answerUntilConfig,
  BELOW,
  fakeStore,
  joinViewer,
  ORIGINAL,
  probedOriginal,
  tick,
  waitFor,
} from "./engine.fallback.fixtures";
import {
  fixture,
  harness,
  hello,
  holdAfterFirstFrame,
  source,
} from "./peer-session.fixtures";

// BUG-012（使用者決定 2026-12-02，passthrough.md §8，取代 BUG-005 的「改送原片」）：
// 房間畫質低於片源時絕不送原片；第二層不能用就第三層，原因碼分得出是哪一種情況。

describe("BUG-012：房間畫質低於片源時絕不送原片", () => {
  it.each([
    ["試轉太慢", { trialSpeed: 0.8 }, "transcode-trial-slow"],
    [
      "編碼器不能用",
      { trialError: new TranscodeError("encoder", "NotSupportedError") },
      "transcode-encoder",
    ],
    [
      "解碼器不能用",
      { trialError: new TranscodeError("decoder", "unsupported-config") },
      "transcode-decoder",
    ],
    ["轉碼途中出錯", { trialError: new Error("boom") }, "transcode-error"],
  ] as const)(
    "%s：預算夠、收看端能解原片也走第三層，原因 %s，不 probe 原片",
    async (_name, opts, reason) => {
      const host = new PassthroughHost(undefined, () => fakeStore(opts).store);
      try {
        host.setUploadBps(1000e6);
        host.setRoomTarget(BELOW);
        await host.setFile(fixture("hevc-aac.mkv"));
        await tick();
        const { h, config } = await joinViewer(host);
        expect(config).toMatchObject({ tier: "live", reason });
        expect(probedOriginal(h.received)).toBe(false);
        expect(host.getView().reasons.viewer).toBe(reason);
        expect(host.getView().transcodeIssue?.reason).toBe(reason);
        expect(host.getView().transcodeIssue?.detail).toContain("hev1.");
      } finally {
        host.destroy();
      }
    },
  );

  it("解析度相同、只有畫質等級低於原片：也不送原片，走第二層；試轉太慢改第三層", async () => {
    // hevc-aac.mkv 高度 90：測「原片解析度（null）」與「明確同解析度（90）」。
    for (const targetHeight of [null, 90]) {
      const sameHeightLowBitrate = {
        targetHeight,
        maxBitrate: 1_000,
        level: "low" as const,
        allowOriginal: true,
      };
      for (const [trialSpeed, tier, reason] of [
        [3, "transcode", undefined],
        [0.8, "live", "transcode-trial-slow"],
      ] as const) {
        const host = new PassthroughHost(
          undefined,
          () => fakeStore({ trialSpeed }).store,
        );
        try {
          host.setUploadBps(1000e6);
          host.setRoomTarget(sameHeightLowBitrate);
          await host.setFile(fixture("hevc-aac.mkv"));
          await tick();
          const { h, config } = await joinViewer(host);
          expect(config.tier).toBe(tier);
          if (reason) expect(config).toMatchObject({ reason });
          expect(probedOriginal(h.received)).toBe(false);
        } finally {
          host.destroy();
        }
      }
    }
  });

  it("直播中只把位元率降約 5% 也會切到第二層", async () => {
    const host = new PassthroughHost(undefined, () => fakeStore({}).store);
    const file = "hevc-aac.mkv";
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(ORIGINAL);
      await host.setFile(fixture(file));
      const { h, config } = await joinViewer(host);
      expect(config.tier).toBe("passthrough");
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await waitFor(h.received, "position");
      const from = h.received.length;
      const { bitrate } = await source(file);
      host.setRoomTarget({
        ...ORIGINAL,
        level: "high",
        allowOriginal: true,
        maxBitrate: Math.floor(bitrate * 0.95),
      });
      const next = await answerUntilConfig(h, from);
      expect(next).toMatchObject({ tier: "live", reason: "transcode-pending" });
      expect(
        await answerUntilConfig(h, h.received.indexOf(next) + 1),
      ).toMatchObject({ tier: "transcode" });
      expect(probedOriginal(h.received, from)).toBe(false);
    } finally {
      host.destroy();
    }
  });

  it("建不出轉碼器（例如沒有 VideoEncoder）時顯示可分辨的原因", async () => {
    const host = new PassthroughHost(undefined, () => {
      throw new TranscodeError("encoder", "missing-api");
    });
    try {
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("hevc-aac.mkv"));
      const { config } = await joinViewer(host);
      expect(config).toMatchObject({
        tier: "live",
        reason: "transcode-encoder",
      });
      expect(host.getView().transcodeIssue?.detail).toContain(
        "err=missing-api",
      );
    } finally {
      host.destroy();
    }
  });

  it("第二層播放中變慢：改第三層（transcode-slow），不回頭送原片", async () => {
    let created: ReturnType<typeof fakeStore> | null = null;
    const host = new PassthroughHost(undefined, () => {
      created = fakeStore({ trialSpeed: 2.5 });
      return created.store;
    });
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("hevc-aac.mkv"));
      await tick();
      const { h, config } = await joinViewer(host);
      expect(config).toMatchObject({ tier: "transcode" });
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(host.getView().tiers.viewer).toBe("transcode");
      const from = h.received.length;
      created!.triggerSlow();
      const live = await waitFor(h.received, "config", from);
      expect(live).toMatchObject({ tier: "live", reason: "transcode-slow" });
      await tick();
      expect(probedOriginal(h.received, from)).toBe(false);
      expect(host.getView().reasons.viewer).toBe("transcode-slow");
    } finally {
      host.destroy();
    }
  });

  it.each([false, true])(
    "調低畫質時正在換片分析（%s）：試轉開始與失敗時更新第三層原因",
    async (switchingFile) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const host = new PassthroughHost(
        undefined,
        () => fakeStore({ trialSpeed: 0.5, gate }).store,
      );
      try {
        host.setUploadBps(1000e6);
        host.setRoomTarget(ORIGINAL);
        await host.setFile(fixture("hevc-aac.mkv"));
        const { h, config } = await joinViewer(host);
        expect(config).toMatchObject({ tier: "passthrough" });
        h.send({ type: "ready", config: config.config, epoch: 1 });
        await waitFor(h.received, "position");
        // 房主把畫質調低（BUG-011／BUG-012 的情境）：試轉一開始就停止原片。
        const from = h.received.length;
        const switching = switchingFile
          ? host.setFile(fixture("hevc-aac.mkv"))
          : null;
        host.setRoomTarget(BELOW);
        if (switching) {
          expect(host.getView().reasons.viewer).toBe("room-quality");
          await switching;
        }
        const pending = await waitFor(
          h.received,
          "config",
          from,
          (message) => message.reason === "transcode-pending",
        );
        expect(pending).toMatchObject({
          tier: "live",
          reason: "transcode-pending",
        });
        expect(host.getView().reasons.viewer).toBe("transcode-pending");
        release();
        const after = await waitFor(
          h.received,
          "config",
          h.received.indexOf(pending) + 1,
        );
        expect(after).toMatchObject({
          tier: "live",
          reason: "transcode-trial-slow",
        });
        expect(host.getView().reasons.viewer).toBe("transcode-trial-slow");
        expect(probedOriginal(h.received, from)).toBe(false);
      } finally {
        host.destroy();
      }
    },
  );

  it("試轉期間已在第一層的人，試轉成功後改走第二層", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialSpeed: 3, gate }).store,
    );
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(ORIGINAL);
      await host.setFile(fixture("hevc-aac.mkv"));
      const h = harness();
      host.hook.onPeerLink(h.link);
      h.send({ ...hello, chunk: 128 });
      const config = await answerUntilConfig(h);
      const openData = vi.spyOn(h.link, "openData");
      expect(config).toMatchObject({ tier: "passthrough" });
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await waitFor(h.received, "position");
      const originalData = openData.mock.results[0]!.value;
      const from = h.received.length;
      const data =
        originalData as import("../../transport/common/data-channel-fake").FakeRtcDataChannel;
      const peer = data.peer!;
      const record = peer.onmessage!;
      const original = new PieceAssembler(128, () => ({
        status: "active",
        pieceSize: config.video!.init.size,
      }));
      peer.onmessage = (event) => {
        record(event);
        host.setRoomTarget(BELOW);
      };
      h.send({
        type: "req",
        reqId: 1,
        config: config.config,
        epoch: 1,
        index: null,
        track: 0,
        pieces: [0, 1],
      });
      await vi.waitFor(() => expect(h.data).toHaveLength(1));
      expect(original.push(h.data[0]!)).toMatchObject({ type: "partial" });
      await waitFor(h.received, "config", from, (m) => m.tier === "live");
      expect(originalData.readyState).toBe("closed");
      release();
      const next = await answerUntilConfig(h, h.received.length);
      expect(next).toMatchObject({ tier: "transcode" });
      h.send({ type: "ready", config: next.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      h.send({
        type: "req",
        reqId: 2,
        config: next.config,
        epoch: 1,
        index: null,
        track: 0,
        pieces: [0, 1],
      });
      await vi.waitFor(() => expect(h.data).toHaveLength(2));
      const frame = decodeFrame(h.data[1]!);
      expect(frame).toMatchObject({
        ok: true,
        header: { config: next.config, offset: 0 },
      });
      const transcoded = new PieceAssembler(128, () => ({
        status: "active",
        pieceSize: next.video!.init.size,
      }));
      expect(transcoded.push(h.data[1]!)).toMatchObject({ type: "piece" });
      expect(openData).toHaveBeenCalledTimes(2);
      expect(probedOriginal(h.received, from)).toBe(false);
    } finally {
      host.destroy();
    }
  });

  it("換成需試轉的 4K 片時，合規舊頻道送完手上的小塊並沿用", async () => {
    const gate = deferred<void>();
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ gate: gate.promise }).store,
    );
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget({ ...ORIGINAL, targetHeight: 1080 });
      await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
      const h = harness();
      const open = vi.spyOn(h.link, "openData");
      host.hook.onPeerLink(h.link);
      h.send({ ...hello, chunk: 128 });
      const config = await answerUntilConfig(h);
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await waitFor(h.received, "position");
      const channel = open.mock.results[0]!.value as FakeRtcDataChannel;
      const release = holdAfterFirstFrame(channel);
      const initReq = {
        type: "req",
        config: config.config,
        epoch: 1,
        index: null,
        track: 0,
        pieces: [0, 1],
      } as const;
      h.send({ ...initReq, pieces: [0, 1], reqId: 1 });
      await vi.waitFor(() => expect(h.data).toHaveLength(1));
      const from = h.received.length;
      await host.setFile(fixture("passthrough/h264-2160p-40s-aac.mp4"));
      expect(channel.readyState).toBe("open");
      h.send({ ...initReq, pieces: [0, 1], reqId: 2 });
      release();
      const assembler = new PieceAssembler(128, () => ({
        status: "active",
        pieceSize: config.video!.init.size,
      }));
      let cursor = 0;
      const assembled: ReturnType<PieceAssembler["push"]>[] = [];
      await vi.waitFor(() => {
        while (cursor < h.data.length)
          assembled.push(assembler.push(h.data[cursor++]!));
        expect(assembled.at(-1)).toMatchObject({
          type: "piece",
          header: { reqId: 1 },
        });
      });
      gate.resolve();
      const next = await answerUntilConfig(h, from);
      expect(next.tier).toBe("transcode");
      h.send({ type: "ready", config: next.config, epoch: 1 });
      await waitFor(h.received, "position", from);
      expect(open).toHaveBeenCalledTimes(1);
      expect(h.data.map((frame) => decodeFrame(frame))).toEqual(
        h.data.map(() =>
          expect.objectContaining({
            ok: true,
            header: expect.objectContaining({ reqId: 1 }),
          }),
        ),
      );
    } finally {
      gate.resolve();
      host.destroy();
    }
  });

  it("試轉期間還在握手的人：不開始送原片（不回 position），試轉成功後改走第二層", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const host = new PassthroughHost(
      undefined,
      () => fakeStore({ trialSpeed: 3, gate }).store,
    );
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget(ORIGINAL);
      await host.setFile(fixture("hevc-aac.mkv"));
      const { h, config } = await joinViewer(host);
      expect(config).toMatchObject({ tier: "passthrough" });
      const from = h.received.length;
      host.setRoomTarget(BELOW);
      h.send({ type: "ready", config: config.config, epoch: 1 });
      await tick();
      await tick();
      expect(h.received.slice(from).some((m) => m.type === "position")).toBe(
        false,
      );
      expect(h.data).toHaveLength(0);
      release();
      const next = await answerUntilConfig(h, h.received.length);
      expect(next).toMatchObject({ tier: "transcode" });
      expect(probedOriginal(h.received, from)).toBe(false);
    } finally {
      host.destroy();
    }
  });
});
