/**
 * BUG-016 第三次複審回歸測試（必修 A、C、D）。
 * 全程以事件與可推進假時鐘驗證，不用真實 setTimeout 等待。
 */
import { describe, expect, it, vi } from "vitest";
import { derivePlaybackGate } from "../../player/use-passthrough-playback";
import {
  flush,
  readySource,
  setup as setupHostSession,
} from "../../room/host-session.fixtures";
import type { ViewerPeerLink } from "../../transport";
import { PassthroughHost } from "../host/engine";
import { realEnv, type PassthroughHostEnv } from "../host/engine-view";
import { BELOW, fakeStore, waitFor } from "../host/engine.fallback.fixtures";
import { HOST_TIMEOUTS } from "../host/peer-session";
import { fixture, harness, hello } from "../host/peer-session.fixtures";
import type { SourceModel } from "../host/source-model";
import { PassthroughViewer } from "../viewer/engine";
import type { PreprocessResult } from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function manualTimerEnv(): {
  env: PassthroughHostEnv;
  advance(ms: number): void;
} {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const env: PassthroughHostEnv = {
    ...realEnv(),
    now: () => now,
    hostClock: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id as number);
    },
    setInterval: () => 0,
    clearInterval: () => {},
  };
  return {
    env,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let pick: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].at <= target && (!pick || entry[1].at < pick[1].at)) {
            pick = entry;
          }
        }
        if (!pick) break;
        timers.delete(pick[0]);
        now = pick[1].at;
        pick[1].fn();
      }
      now = target;
    },
  };
}

function make4kModel(original: SourceModel): SourceModel {
  const entry = original.video.entry;
  return {
    ...original,
    video: {
      ...original.video,
      entry:
        entry.kind === "video"
          ? { ...entry, width: 3840, height: 2160 }
          : entry,
    },
  };
}

describe("BUG-016 第三次複審回歸（必修 A、C、D）", () => {
  it("必修 D：沒有開啟 pt-ctl 的一般片源連線照樣掛載 WebRTC，且 link 增減會通知訂閱者", () => {
    const viewer = new PassthroughViewer();
    const notifications = vi.fn();
    const unsubscribe = viewer.subscribe(notifications);
    const closed = new AbortController();
    const link: ViewerPeerLink = {
      hostId: "host",
      sctpMaxMessageSize: 65536,
      closed: closed.signal,
      path: () => "direct",
      getStats: async () => new Map() as unknown as RTCStatsReport,
      onPathChange: () => () => {},
      // 模擬始終沒有開啟 pt-ctl（不呼叫 handler）。
      onDataChannel: () => () => {},
    };

    viewer.hook.onPeerLink(link);
    expect(viewer.hasLink()).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(viewer.getTier()).toBe("pending");
    expect(viewer.getPendingReason()).toBeNull();
    // 沒收到 config { tier: 'pending', reason: 'transcode-preprocess' } 前不可擋 WebRTC。
    expect(
      derivePlaybackGate(viewer.getTier(), viewer.getPendingReason()),
    ).toEqual({
      passthrough: false,
      waitingPreprocess: false,
      holdWebRTC: false,
    });

    // link 關閉時即使仍在 pending 也必須通知訂閱者。
    closed.abort();
    expect(viewer.hasLink()).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(2);

    // 唯有明確收到 transcode-preprocess 等待或在 transcode 才擋 WebRTC。
    expect(derivePlaybackGate("pending", "transcode-preprocess")).toEqual({
      passthrough: false,
      waitingPreprocess: true,
      holdWebRTC: true,
    });
    expect(derivePlaybackGate("transcode", null)).toEqual({
      passthrough: true,
      waitingPreprocess: false,
      holdWebRTC: true,
    });

    unsubscribe();
    viewer.destroy();
  });

  it("必修 A1：舊片在等 ready 時換片且新片探測超過 5 秒，不會先送 live/timeout-ready", async () => {
    const clock = manualTimerEnv();
    let probeGate: ReturnType<typeof deferred<boolean>> | null = null;
    const preprocessGate = deferred<PreprocessResult>();
    const host = new PassthroughHost(
      {
        ...clock.env,
        shouldPreprocess: () =>
          probeGate ? probeGate.promise : Promise.resolve(false),
        preprocess: () => preprocessGate.promise,
      },
      () => fakeStore({ trialSpeed: 2.5 }).store,
    );
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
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
      await waitFor(h.received, "config");
      // 故意停在 ready 階段（5 秒計時器啟動中），再換片並讓新片探測卡超過 5 秒。
      const from = h.received.length;
      probeGate = deferred<boolean>();
      const switching = host.setFile(fixture("h264-2160p-aac.mp4"));
      await vi.waitFor(() => expect(host.getView().analyzing).toBe(true));

      clock.advance(HOST_TIMEOUTS.ready + 2_000);
      expect(
        h.received
          .slice(from)
          .some((m) => m.type === "config" && m.tier === "live"),
      ).toBe(false);

      probeGate.resolve(true);
      await vi.waitFor(() =>
        expect(host.getView().preprocessing).not.toBeNull(),
      );
      expect(h.received.slice(from)).toContainEqual({
        type: "config",
        config: 0,
        tier: "pending",
        reason: "transcode-preprocess",
      });
      preprocessGate.resolve({
        ok: true,
        model: make4kModel((host as unknown as { model: SourceModel }).model),
        width: 3840,
        height: 2160,
        dispose: async () => {},
      });
      await switching;
    } finally {
      host.destroy();
    }
  });

  it("必修 A2/A3：轉碼中進入 pending 後，遲到的 ping（仍回 pong）／streaming／setMediaPaused 拒絕都不會誤降第三層", async () => {
    const clock = manualTimerEnv();
    let probeGate: ReturnType<typeof deferred<boolean>> | null = null;
    const preprocessGate = deferred<PreprocessResult>();
    const pauseDeferred = deferred<void>();
    const host = new PassthroughHost(
      {
        ...clock.env,
        shouldPreprocess: () =>
          probeGate ? probeGate.promise : Promise.resolve(false),
        preprocess: () => preprocessGate.promise,
      },
      () => fakeStore({ trialSpeed: 2.5 }).store,
    );
    try {
      host.setUploadBps(500e6);
      host.setRoomTarget(BELOW);
      await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
      const h = harness("direct");
      // 模擬進入 serving 時 mediaPaused 已為 true，但 setMediaPaused(true) 的 Promise 尚未完成。
      const origPause = h.link.setMediaPaused.bind(h.link);
      h.link.setMediaPaused = async (paused) => {
        await origPause(paused);
        if (paused) return pauseDeferred.promise;
      };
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
      h.send({ type: "ready", config: cfg.config, epoch: 1 });
      await waitFor(h.received, "position");
      expect(h.link.mediaPaused).toBe(true);

      // 換片並進入預處理等待。
      const from = h.received.length;
      probeGate = deferred<boolean>();
      const switching = host.setFile(fixture("h264-2160p-aac.mp4"));
      probeGate.resolve(true);
      await vi.waitFor(() =>
        expect(host.getView().preprocessing).not.toBeNull(),
      );
      expect(h.received.slice(from)).toContainEqual({
        type: "config",
        config: 0,
        tier: "pending",
        reason: "transcode-preprocess",
      });

      // 遲到的 ping 必須照回 pong，且 ping 與 streaming 不可重設 5 秒靜默計時器。
      const beforePing = h.received.length;
      h.send({ type: "ping", t0: 1234 });
      expect(h.received.slice(beforePing)).toContainEqual(
        expect.objectContaining({ type: "pong", t0: 1234 }),
      );
      h.send({ type: "streaming", config: cfg.config, on: false });
      clock.advance(HOST_TIMEOUTS.silence + 2_000);

      // 舊世代的 setMediaPaused(true) 遲到拒絕，不可觸發 live/pause。
      pauseDeferred.reject(new Error("late pause failure"));
      await Promise.resolve();
      await Promise.resolve();

      expect(
        h.received
          .slice(from)
          .some((m) => m.type === "config" && m.tier === "live"),
      ).toBe(false);
      expect(host.getView().tiers[h.link.memberId]).toBe("pending");

      preprocessGate.resolve({
        ok: false,
        issue: { reason: "transcode-preprocess-cancel", detail: "" },
      });
      await switching;
    } finally {
      host.destroy();
    }
  });

  it("必修 C：pagehide 後維持阻擋狀態，在 pageshow 恢復並重新判斷前不可啟動直播或掛回 tracks", async () => {
    const events = new EventTarget();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = events.addEventListener.bind(
      events,
    ) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = events.removeEventListener.bind(
      events,
    ) as typeof globalThis.removeEventListener;

    try {
      const t = setupHostSession({ intent: true });
      try {
        t.connect();
        let probeGate = deferred<boolean>();
        const env = (
          t.session.passthrough as unknown as {
            env: {
              shouldPreprocess?: () => Promise<boolean>;
            };
          }
        ).env;
        env.shouldPreprocess = () => probeGate.promise;

        const firstRun = t.session.passthrough.setFile(
          fixture("h264-2160p-aac.mp4"),
        );
        await vi.waitFor(() =>
          expect(t.session.passthrough.getView().analyzing).toBe(true),
        );
        t.session.setSource(readySource());
        await flush();
        expect(t.transports).toHaveLength(0);
        expect(t.session.getView().phase).toBe("waiting");

        // pagehide 清掉 analyzing／preprocessing，但 pageHidden=true 必須繼續擋住開播。
        events.dispatchEvent(new Event("pagehide"));
        probeGate.resolve(false);
        await firstRun;
        await flush();
        expect(t.session.passthrough.getView().pageHidden).toBe(true);
        expect(t.transports).toHaveLength(0);
        expect(t.session.getView().phase).toBe("waiting");

        // pageshow persisted 後進入重新探測：探測結束前仍不可開播。
        probeGate = deferred<boolean>();
        events.dispatchEvent(
          Object.assign(new Event("pageshow"), { persisted: true }),
        );
        await vi.waitFor(() =>
          expect(t.session.passthrough.getView().analyzing).toBe(true),
        );
        await flush();
        expect(t.transports).toHaveLength(0);

        // 重新判斷結束（不需預處理）後才解除阻塞、啟動直播。
        probeGate.resolve(false);
        await vi.waitFor(() =>
          expect(t.session.passthrough.getView().analyzing).toBe(false),
        );
        await flush();
        expect(t.transports).toHaveLength(1);
        const transport = t.transports[0]!;
        const replaced = vi.spyOn(transport, "replaceTrack");

        // 已在直播時遇到 pagehide：必須把 tracks 撤為 null，未恢復前不可掛回 tracks。
        events.dispatchEvent(new Event("pagehide"));
        await flush();
        expect(t.session.passthrough.getView().pageHidden).toBe(true);
        expect(replaced).toHaveBeenCalledWith("video", null);
        expect(replaced).toHaveBeenCalledWith("audio", null);
        replaced.mockClear();
        // 即使來源再次觸發 setSource，pageHidden 期間仍不可掛回軌道。
        t.session.setSource(readySource());
        await flush();
        expect(replaced).not.toHaveBeenCalled();
      } finally {
        t.detach();
      }
    } finally {
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    }
  });

  it("建議 C：一般片源在轉碼中遇到 pagehide → pageshow，收看者端不出現 live/no-source", async () => {
    const events = new EventTarget();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = events.addEventListener.bind(
      events,
    ) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = events.removeEventListener.bind(
      events,
    ) as typeof globalThis.removeEventListener;

    try {
      const host = new PassthroughHost(
        {
          ...realEnv(),
          shouldPreprocess: async () => false,
        },
        () => fakeStore({ trialSpeed: 2.5 }).store,
      );
      try {
        host.setUploadBps(500e6);
        host.setRoomTarget(BELOW);
        await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
        const h = harness("direct");
        host.hook.onPeerLink(h.link);
        h.send(hello);
        const probe1 = await waitFor(h.received, "probe");
        h.send({
          type: "probeResult",
          config: probe1.config,
          video: true,
          audio: true,
        });
        const cfg1 = await waitFor(h.received, "config");
        expect(cfg1.tier).toBe("transcode");
        h.send({ type: "ready", config: cfg1.config, epoch: 1 });
        await waitFor(h.received, "position");
        expect(host.getView().tiers[h.link.memberId]).toBe("transcode");

        const from = h.received.length;
        events.dispatchEvent(new Event("pagehide"));
        expect(host.getView().pageHidden).toBe(true);
        // pagehide 當下不可送出 live/no-source（或任何 live 降層）。
        expect(
          h.received
            .slice(from)
            .some(
              (m) =>
                m.type === "config" &&
                m.tier === "live" &&
                m.reason === "no-source",
            ),
        ).toBe(false);

        // pageshow persisted 恢復後重新握手回到 transcode，全程無 live/no-source。
        events.dispatchEvent(
          Object.assign(new Event("pageshow"), { persisted: true }),
        );
        const probe2 = await waitFor(h.received, "probe", from);
        h.send({
          type: "probeResult",
          config: probe2.config,
          video: true,
          audio: true,
        });
        const cfg2 = await waitFor(h.received, "config", from);
        expect(cfg2.tier).toBe("transcode");
        expect(
          h.received
            .slice(from)
            .some(
              (m) =>
                m.type === "config" &&
                m.tier === "live" &&
                m.reason === "no-source",
            ),
        ).toBe(false);
      } finally {
        host.destroy();
      }
    } finally {
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    }
  });
});
