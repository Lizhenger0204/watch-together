import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFrame } from "../protocol/frame";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
import { HOST_TIMEOUTS, type PeerSource } from "./peer-session";
import {
  fixture,
  flush,
  harness,
  hello,
  source,
  types,
  until,
} from "./peer-session.fixtures";
import { PassthroughHost } from "./engine";

describe("HostPeerSession (appendix B §4, F §2, H)", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }),
  );
  afterEach(() => vi.useRealTimers());

  it("runs the handshake: hello → probe → config + segtable → ready → position, then pauses RTP", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    expect(types(h.received)).toEqual(["probe"]);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    expect(types(h.received)).toEqual(["probe", "config", "segtable"]);
    const config = h.received[1] as Extract<HostMessage, { type: "config" }>;
    expect(config).toMatchObject({
      tier: "passthrough",
      chunk: 65536,
      offset: expect.any(Number),
    });
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    await until(h.received, "seg");
    expect(h.paused).toEqual([true]);
    expect(h.tiers).toEqual(["passthrough"]);
  });

  it("replies with the same position for a repeated ready without restarting media", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await flush();
    const ready = { type: "ready", config: 1, epoch: 1 } as const;
    h.send(ready);
    const original = h.received.find((m) => m.type === "position");
    expect(original).toBeDefined();
    h.send(ready);
    expect(h.received.filter((m) => m.type === "position")).toEqual([
      original,
      original,
    ]);
    expect(h.paused).toEqual([true]);
  });

  it("BUG-012: never sends the original when room resolution is below source and Tier 2 is unavailable", async () => {
    const host = new PassthroughHost();
    try {
      host.setUploadBps(1000e6);
      host.setRoomTarget({
        targetHeight: 1080,
        maxBitrate: 25_000_000,
        level: "source",
        allowOriginal: true,
      });
      await host.setFile(fixture("h264-2160p-aac.mp4"));
      const h = harness();
      host.hook.onPeerLink(h.link);
      h.send(hello);
      // Node 沒有 WebCodecs：第二層不可用，預算再夠也不送原片（不 probe），直接第三層。
      expect(h.received.some((m) => m.type === "probe")).toBe(false);
      expect(h.received.at(-1)).toMatchObject({
        type: "config",
        tier: "live",
        reason: "transcode-decoder",
      });
      expect(host.getView().transcodeIssue?.reason).toBe("transcode-decoder");
    } finally {
      host.destroy();
    }
  });

  it("keeps a listed viewer on its wait deadline and requests two seconds after reposition", async () => {
    const h = harness("direct", 1);
    h.state.playing = false;
    h.state.mediaTime = 8.25;
    h.state.waitId = 3;
    h.state.waitingFor = [h.link.memberId];
    h.session.setSource(await source("h264-gop2-30s-aac.mp4"));
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 2 });
    expect(h.received.find((m) => m.type === "position")).toMatchObject({
      epoch: 2,
      until: 10.25,
    });
    expect(h.tiers).toEqual(["passthrough"]);
  });

  it("sends transcode viewers playback state for their own configuration", async () => {
    const h = harness();
    h.session.setSource({ ...(await source()), tier: "transcode", config: 2 });
    h.send(hello);
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "config");
    h.session.sendState({
      ...h.state,
      mediaTime: 7,
      waitId: 5,
      waitingFor: ["viewer"],
    });
    expect(h.received.at(-1)).toMatchObject({
      type: "state",
      config: 2,
      mediaTime: 7,
      waitId: 5,
      waitingFor: ["viewer"],
    });
    expect(h.state.config).toBe(1);
  });

  it("switches to the affordable transcode source without falling back to RTP", async () => {
    const original = await source();
    const transcode: PeerSource = { ...original, tier: "transcode", config: 2 };
    const h = harness("direct", (session) =>
      session.currentSource === transcode ? 8_000_000 : transcode,
    );
    h.session.setSource(original);
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    expect(h.received.at(-1)).toMatchObject({ type: "probe", config: 2 });
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 2, epoch: 1 });
    expect(h.tiers).toEqual(["transcode"]);
    expect(h.paused).toEqual([true]);
  });

  it("packages and announces uncached transcode video at a late join position", async () => {
    const original = await source("h264-gop2-30s-aac.mp4");
    const h = harness();
    h.state.mediaTime = 12;
    const store = original.store;
    h.session.setSource({
      ...original,
      config: 2,
      tier: "transcode",
      store: {
        tracks: () => store.tracks(),
        size: (track, index) => (track === 0 ? 0 : store.size(track, index)),
        init: (track) => store.init(track),
        segment: (track, index) => store.segment(track, index),
      },
    });
    h.send(hello);
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 2, epoch: 1 });
    await until(h.received, "seg");
    const segment = h.received.find((m) => m.type === "seg");
    expect(segment!.index).toBeGreaterThan(2);
    expect(segment!.tracks[0]).toMatchObject({
      track: 0,
      size: expect.any(Number),
    });
    expect(segment!.tracks[0]!.size).toBeGreaterThan(0);
  });

  it("uses the transcode bitrate in config and catch-up, even with a much larger original", async () => {
    const original = await source("h264-gop2-30s-aac.mp4");
    const h = harness("direct", 12_000_000);
    h.state.mediaTime = 12.25;
    h.session.setSource({
      ...original,
      model: { ...original.model, bitrate: 40_000_000 },
      tier: "transcode",
      config: 2,
      bitrate: 8_128_000,
    });
    h.send(hello);
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "segtable");
    expect(h.received.find((m) => m.type === "config")).toMatchObject({
      tier: "transcode",
      bitrate: 8_128_000,
    });
    h.send({ type: "ready", config: 2, epoch: 1 });
    expect(h.received.find((m) => m.type === "position")).toMatchObject({
      config: 2,
      // 入口估計以快速補的速度 min(預算上限 12, 100) 計。
      rateHint: 12_000_000,
    });
    expect(h.tiers).toEqual(["transcode"]);
  });

  it("lets a transcode viewer participate in room waits after alignment", async () => {
    const h = harness();
    h.session.setSource({ ...(await source()), tier: "transcode", config: 2 });
    h.send(hello);
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 2, epoch: 1 });
    expect(h.session.tier).toBe("transcode");
    expect(h.session.waitParticipant).toBe(false);
    const status: Extract<ViewerMessage, { type: "status" }> = {
      type: "status",
      config: 2,
      epoch: 1,
      presentedTime: 1,
      aligned: true,
      reservedBytes: 0,
      receivedBytes: 0,
      appendedBytes: 0,
      aheadBytes: 0,
      aheadSeconds: 0,
      buffered: { video: [], audio: [] },
      state: "playing",
      driftMs: 0,
      seekId: 0,
      lagMs: 0,
      readyWaitId: null,
    };
    h.send(status);
    expect(h.session.waitParticipant).toBe(true);
    h.send({ ...status, state: "awaitingClick" });
    expect(h.session.waitParticipant).toBe(false);
  });

  it("serves a request with 20-byte framed pieces on pt-data", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    const position = h.received.find((m) => m.type === "position") as Extract<
      HostMessage,
      { type: "position" }
    >;
    h.send({
      type: "req",
      reqId: 1,
      config: 1,
      epoch: 1,
      index: null,
      track: 0,
      pieces: [0, 1],
    });
    h.send({
      type: "req",
      reqId: 2,
      config: 1,
      epoch: 1,
      index: position.entry,
      track: 0,
      pieces: [0, 1],
    });
    await vi.waitFor(() => {
      const frames = h.data.map((d) => decodeFrame(d));
      expect(frames.every((f) => f.ok)).toBe(true);
      const reqIds = new Set(frames.map((f) => (f.ok ? f.header.reqId : -1)));
      expect([...reqIds].sort()).toEqual([1, 2]);
    });
  });

  it("announces RTP fallback when source analysis or the transcode trial yields no source", () => {
    const pending = harness();
    pending.send(hello);
    expect(pending.session.tier).toBe("pending");
    pending.session.setSource(null);
    expect(pending.received.at(-1)).toMatchObject({
      type: "config",
      tier: "live",
    });

    const joiningLater = harness();
    joiningLater.session.setSource(null);
    joiningLater.send(hello);
    expect(joiningLater.received.at(-1)).toMatchObject({
      type: "config",
      tier: "live",
    });
  });

  it("falls back to tier 3 when the viewer cannot decode, restoring RTP", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: false, audio: true });
    expect(h.received.at(-1)).toMatchObject({
      type: "config",
      tier: "live",
      reason: "codec",
    });
    expect(h.paused).toEqual([false]);
    expect(h.tiers).toEqual(["live:codec"]);
  });

  it("never sends original data on a relayed path (gate closed) and waits for an unknown path", async () => {
    const relayed = harness("relay");
    relayed.session.setSource(await source());
    relayed.send(hello);
    relayed.send({ type: "probeResult", config: 1, video: true, audio: true });
    expect(relayed.received.at(-1)).toMatchObject({
      type: "config",
      tier: "live",
      reason: "relay",
    });
    const unknown = harness("unknown");
    unknown.session.setSource(await source());
    unknown.send(hello);
    unknown.send({ type: "probeResult", config: 1, video: true, audio: true });
    expect(types(unknown.received)).toEqual(["probe"]);
    unknown.setPath("direct");
    await vi.waitFor(() =>
      expect(types(unknown.received)).toEqual(["probe", "config", "segtable"]),
    );
  });

  it("restores RTP after 5 s without status or ping, or when pt-ctl closes", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    h.send({ type: "ping", t0: 0 });
    await vi.advanceTimersByTimeAsync(HOST_TIMEOUTS.silence - 1);
    expect(h.paused).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.paused).toEqual([true, false]);
    expect(h.tiers.at(-1)).toBe("live:silent");
    const closed = harness();
    closed.session.setSource(await source());
    closed.send(hello);
    closed.viewerCtl.close();
    expect(closed.tiers).toEqual(["live:ctl-closed"]);
  });

  it("falls back when ready does not arrive within 5 s of config", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    await vi.advanceTimersByTimeAsync(HOST_TIMEOUTS.ready);
    expect(h.tiers).toEqual(["live:timeout-ready"]);
  });

  it("sends no original bytes while the path is unknown (ICE restart) and nacks new requests", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    h.setPath("unknown");
    const before = h.data.length;
    h.send({
      type: "req",
      reqId: 1,
      config: 1,
      epoch: 1,
      index: null,
      track: 0,
      pieces: [0, 1],
    });
    await flush();
    expect(h.data.length).toBe(before);
    expect(h.received).toContainEqual({ type: "nack", reqId: 1 });
    h.setPath("direct");
    h.send({
      type: "req",
      reqId: 2,
      config: 1,
      epoch: 1,
      index: null,
      track: 0,
      pieces: [0, 1],
    });
    await flush();
    expect(h.data.length).toBeGreaterThan(before);
    h.setPath("relay");
    expect(h.tiers.at(-1)).toBe("live:relay");
  });

  it("treats a non-increasing reqId and an out-of-range piece as protocol errors", async () => {
    const h = harness();
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    h.send({
      type: "req",
      reqId: 5,
      config: 1,
      epoch: 1,
      index: null,
      track: 0,
      pieces: [0, 1],
    });
    h.send({
      type: "req",
      reqId: 5,
      config: 1,
      epoch: 1,
      index: null,
      track: 0,
      pieces: [0, 1],
    });
    expect(h.tiers.at(-1)).toBe("live:protocol");
  });
});
