import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  flush,
  readySource,
  setup as setupHostSession,
} from "../../room/host-session.fixtures";
import { PassthroughHost } from "../host/engine";
import {
  answerUntilConfig,
  BELOW,
  fakeStore,
  waitFor,
} from "../host/engine.fallback.fixtures";
import { realEnv } from "../host/engine-view";
import { HOST_TIMEOUTS } from "../host/peer-session";
import { harness, hello } from "../host/peer-session.fixtures";
import type { SourceModel } from "../host/source-model";
import { sourceSlotByteLimits } from "../transcode/rate-guard";
import type { TranscodeTarget } from "../transcode/slot-encoder";
import { PassthroughViewer } from "../viewer/engine";
import type { PreprocessProgress, PreprocessResult } from "./index";

const fixture = (name: string) =>
  new Blob([readFileSync(resolve(process.cwd(), "e2e/fixtures", name))]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function make4kModel(original: SourceModel): SourceModel {
  if (original.video.entry.kind !== "video") throw new Error("no video");
  return {
    ...original,
    plan: {
      ...original.plan,
      video: original.plan.video.map((s) => ({ ...s, bytes: 1_000 })),
    },
    video: {
      ...original.video,
      entry: {
        ...original.video.entry,
        width: 3840,
        height: 2160,
      },
      mime: 'video/mp4; codecs="avc1.640033"',
    },
  };
}

/** 假計時器環境，用於精準驗證 5 秒 ready 計時器被清除且不依賴真實時間等待。 */
function manualTimerEnv() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    env: {
      ...realEnv(),
      now: () => now,
      hostClock: () => now,
      setTimeout(fn: () => void, ms: number) {
        const id = nextId++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout(id: unknown) {
        timers.delete(id as number);
      },
      setInterval() {
        return nextId++;
      },
      clearInterval() {},
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: { id: number; at: number; fn: () => void } | null = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!next || entry.at < next.at)) {
            next = { id, ...entry };
          }
        }
        if (!next) break;
        now = next.at;
        timers.delete(next.id);
        next.fn();
      }
      now = target;
    },
  };
}

describe("PassthroughHost／Viewer／HostSession 預處理整合（§3–§7）", () => {
  it("預處理期間通知收看者 pending；完成後帶原片尺寸與 pre=3840x2160、常駐 preprocessed 且片段預算沿用原片", async () => {
    const gate = deferred<PreprocessResult>();
    const dispose = vi.fn().mockResolvedValue(undefined);
    let reportProgress!: (p: PreprocessProgress) => void;
    let originalCaptured: SourceModel | null = null;
    const receivedTargets: TranscodeTarget[] = [];

    const host = new PassthroughHost(
      {
        ...realEnv(),
        shouldPreprocess: async () => true,
        preprocess: async (model, opts) => {
          if (model.video.entry.kind === "video") {
            model.video.entry.width = 7680;
            model.video.entry.height = 4320;
          }
          originalCaptured = model;
          reportProgress = opts.onProgress!;
          const out = await gate.promise;
          return out.ok ? { ...out, model: make4kModel(model) } : out;
        },
      },
      (_model, target) => {
        receivedTargets.push(target);
        return fakeStore({ trialSpeed: 2.0 }).store;
      },
    );

    try {
      host.setRoomTarget({
        targetHeight: null,
        level: "source",
        maxBitrate: 50_000_000,
      });
      const loading = host.setFile(fixture("h264-2160p-aac.mp4"));
      await vi.waitFor(() =>
        expect(host.getView().preprocessing).not.toBeNull(),
      );

      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const pendingCfg = await waitFor(h.received, "config");
      expect(pendingCfg).toMatchObject({
        tier: "pending",
        reason: "transcode-preprocess",
      });
      expect(Object.values(host.getView().tiers)).toEqual(["pending"]);

      reportProgress({
        percent: 42,
        remainingSeconds: 720,
        width: 3840,
        height: 2160,
      });
      expect(host.getView().preprocessing?.percent).toBe(42);

      gate.resolve({
        ok: true,
        model: null as unknown as SourceModel,
        width: 3840,
        height: 2160,
        dispose,
      });
      await loading;
      await vi.waitFor(() =>
        expect(host.getView().preprocessed).not.toBeNull(),
      );

      expect(host.getView().preprocessed).toEqual({
        width: 3840,
        height: 2160,
        sourceWidth: 7680,
        sourceHeight: 4320,
      });
      expect(receivedTargets[0]?.height).toBe(2160);
      expect(receivedTargets[0]?.slotByteLimits).toEqual(
        sourceSlotByteLimits(
          originalCaptured!,
          receivedTargets[0]!.levelVideoCap!,
        ),
      );

      await host.setFile(null);
      expect(host.getView().preprocessed).toBeNull();
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      host.destroy();
    }
  });

  it("取消預處理讓收看者退第三層並帶 transcode-preprocess-cancel，換片重新判斷", async () => {
    let abortedReason: unknown = null;
    const dispose = vi.fn().mockResolvedValue(undefined);
    let runs = 0;

    const host = new PassthroughHost(
      {
        ...realEnv(),
        shouldPreprocess: async () => true,
        preprocess: async (model, opts) => {
          runs++;
          if (runs === 1) {
            await new Promise<void>((resolve) => {
              opts.signal?.addEventListener(
                "abort",
                () => {
                  abortedReason = opts.signal?.reason;
                  resolve();
                },
                { once: true },
              );
            });
            return {
              ok: false,
              issue: {
                reason: "transcode-preprocess-cancel",
                detail: "avc1.4d4028 7680x4320→3840x2160",
              },
            };
          }
          return {
            ok: true,
            model: make4kModel(model),
            width: 3840,
            height: 2160,
            dispose,
          };
        },
      },
      () => fakeStore({ trialSpeed: 2.0 }).store,
    );

    try {
      host.setRoomTarget(BELOW);
      const run1 = host.setFile(fixture("h264-2160p-aac.mp4"));
      await vi.waitFor(() =>
        expect(host.getView().preprocessing).not.toBeNull(),
      );

      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      const pendingCfg = await waitFor(h.received, "config");
      expect(pendingCfg.tier).toBe("pending");

      const afterPending = h.received.length;
      host.cancelPreprocess();
      await run1;

      expect(abortedReason).toBe("cancel");
      expect(host.getView().transcodeIssue?.reason).toBe(
        "transcode-preprocess-cancel",
      );
      const liveCfg = await waitFor(h.received, "config", afterPending);
      expect(liveCfg).toMatchObject({
        tier: "live",
        reason: "transcode-preprocess-cancel",
      });

      // 換片後重新預處理並完成：略過第二片預處理中送出的 pending config，等待最終 transcode config。
      await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
      expect(runs).toBe(2);
      let pendingIdx = -1;
      for (let i = h.received.length - 1; i >= 0; i--) {
        const m = h.received[i]!;
        if (m.type === "config" && m.tier === "pending") {
          pendingIdx = i;
          break;
        }
      }
      const nextCfg = await answerUntilConfig(h, pendingIdx + 1);
      expect(nextCfg.tier).toBe("transcode");
    } finally {
      host.destroy();
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("已開播換片進預處理時，舊收看者在 ready 階段的 5 秒計時器被清除，不會誤降層", async () => {
    const clock = manualTimerEnv();
    const preprocessGate = deferred<PreprocessResult>();
    let shouldRunPreprocess = false;

    const host = new PassthroughHost(
      {
        ...clock.env,
        shouldPreprocess: async () => shouldRunPreprocess,
        preprocess: async (model) => {
          const out = await preprocessGate.promise;
          return out.ok ? { ...out, model: make4kModel(model) } : out;
        },
      },
      () => fakeStore({ trialSpeed: 2.0 }).store,
    );

    try {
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
      await waitFor(h.received, "config", 0, (m) => m.tier === "transcode");

      // 換成需預處理的新片：舊 ready 5 秒計時器被清掉，推進 7 秒假時鐘不應變 timeout-ready。
      shouldRunPreprocess = true;
      const from = h.received.length;
      const switching = host.setFile(fixture("h264-2160p-aac.mp4"));
      await vi.waitFor(() =>
        expect(host.getView().preprocessing).not.toBeNull(),
      );
      expect(h.received.slice(from)).toContainEqual(
        expect.objectContaining({
          type: "config",
          tier: "pending",
          reason: "transcode-preprocess",
        }),
      );

      clock.advance(HOST_TIMEOUTS.ready + 2_000);
      expect(host.getView().tiers[h.link.memberId]).toBe("pending");
      expect(host.getView().reasons[h.link.memberId]).toBeUndefined();

      const afterPre = h.received.length;
      preprocessGate.resolve({
        ok: true,
        model: null as unknown as SourceModel,
        width: 3840,
        height: 2160,
        dispose: async () => {},
      });
      await switching;
      const nextCfg = await answerUntilConfig(h, afterPre);
      expect(nextCfg.tier).toBe("transcode");
    } finally {
      host.destroy();
    }
  });

  it("pagehide 停止探測／預處理與依賴 4K 版本的試轉供片並刪檔；pageshow persisted 重新判斷", async () => {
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
      const dispose = vi.fn().mockResolvedValue(undefined);
      const storeClose = vi.fn();
      let probeGate = deferred<boolean>();
      let preprocessStarts = 0;

      const host = new PassthroughHost(
        {
          ...realEnv(),
          shouldPreprocess: () => probeGate.promise,
          preprocess: async (model) => {
            preprocessStarts++;
            return {
              ok: true,
              model: make4kModel(model),
              width: 3840,
              height: 2160,
              dispose,
            };
          },
        },
        () => {
          const fake = fakeStore({ trialSpeed: 2.0 }).store;
          fake.close = storeClose;
          return fake;
        },
      );

      try {
        host.setRoomTarget(BELOW);
        const first = host.setFile(fixture("h264-2160p-aac.mp4"));
        await vi.waitFor(() => expect(host.getView().analyzing).toBe(true));
        events.dispatchEvent(new Event("pagehide"));
        probeGate.resolve(true);
        await first;
        expect(preprocessStarts).toBe(0);
        expect(host.getView().preprocessing).toBeNull();

        probeGate = deferred<boolean>();
        probeGate.resolve(true);
        const showEvent = Object.assign(new Event("pageshow"), {
          persisted: true,
        });
        events.dispatchEvent(showEvent);
        await vi.waitFor(() =>
          expect(host.getView().preprocessed).not.toBeNull(),
        );
        expect(preprocessStarts).toBe(1);

        events.dispatchEvent(new Event("pagehide"));
        expect(storeClose).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(host.getView().preprocessed).toBeNull();
      } finally {
        host.destroy();
      }
    } finally {
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    }
  });

  it("收看端 PassthroughViewer 在轉碼中收到換片 pending/transcode-preprocess 時退出轉碼並回報等待原因", () => {
    vi.stubGlobal(
      "MediaSource",
      class extends EventTarget {
        readyState = "closed";
        static isTypeSupported = () => true;
      },
    );
    const createUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:fake-mse");
    const revokeUrl = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const viewer = new PassthroughViewer();
    try {
      let onDataChannel!: (ch: unknown) => void;
      const closed = new AbortController();
      viewer.hook.onPeerLink({
        hostId: "host",
        sctpMaxMessageSize: 65536,
        closed: closed.signal,
        path: () => "direct",
        getStats: async () => new Map() as unknown as RTCStatsReport,
        onPathChange: () => () => {},
        onDataChannel: (cb) => {
          onDataChannel = cb as (ch: unknown) => void;
          return () => {};
        },
      });
      expect(viewer.hasLink()).toBe(true);
      const channel: {
        label: string;
        readyState: string;
        bufferedAmount: number;
        bufferedAmountLowThreshold: number;
        onmessage: ((ev: { data: string }) => void) | null;
        send: () => void;
        close: () => void;
      } = {
        label: "pt-ctl",
        readyState: "open",
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        onmessage: null,
        send() {},
        close() {},
      };
      onDataChannel(channel);
      // 先進入第二層轉碼播放，再模擬房主換片進預處理送出 pending。
      channel.onmessage?.({
        data: JSON.stringify({
          type: "config",
          config: 1,
          tier: "transcode",
          chunk: 65536,
          video: {
            mime: 'video/mp4; codecs="avc1.640028"',
            init: { size: 512, pieces: ["0".repeat(64)] },
          },
          offset: 0,
          start: 0,
          end: 10,
          bitrate: 5_000_000,
          frame: 1 / 24,
          lastFrame: 1 / 24,
          segments: 5,
        }),
      });
      expect(viewer.getTier()).toBe("transcode");
      expect(viewer.getPendingReason()).toBeNull();

      channel.onmessage?.({
        data: JSON.stringify({
          type: "config",
          config: 0,
          tier: "pending",
          reason: "transcode-preprocess",
        }),
      });
      expect(viewer.getTier()).toBe("pending");
      expect(viewer.getPendingReason()).toBe("transcode-preprocess");
      expect(revokeUrl).toHaveBeenCalledWith("blob:fake-mse");
    } finally {
      viewer.destroy();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("HostSession 在探測中與預處理中延後既有開播意圖，結束後才執行 startLive", async () => {
    const t = setupHostSession({ intent: true });
    try {
      t.connect();
      const probeGate = deferred<boolean>();
      const preprocessGate = deferred<PreprocessResult>();
      const env = (
        t.session.passthrough as unknown as {
          env: {
            shouldPreprocess?: () => Promise<boolean>;
            preprocess?: () => Promise<PreprocessResult>;
          };
        }
      ).env;
      env.shouldPreprocess = () => probeGate.promise;
      env.preprocess = () => preprocessGate.promise;

      const fileRun = t.session.passthrough.setFile(
        fixture("h264-2160p-aac.mp4"),
      );
      await vi.waitFor(() =>
        expect(t.session.passthrough.getView().analyzing).toBe(true),
      );

      // 即使片源就緒，探測中不可啟動 startLive。
      t.session.setSource(readySource());
      await flush();
      expect(t.transports).toHaveLength(0);
      expect(t.session.getView().phase).toBe("waiting");

      // 進入預處理中同樣不可啟動 startLive。
      probeGate.resolve(true);
      await vi.waitFor(() =>
        expect(t.session.passthrough.getView().preprocessing).not.toBeNull(),
      );
      await flush();
      expect(t.transports).toHaveLength(0);
      expect(t.session.getView().phase).toBe("waiting");

      // 取消預處理後解除阻塞，既有開播意圖自動啟動 startLive。
      preprocessGate.resolve({
        ok: false,
        issue: {
          reason: "transcode-preprocess-cancel",
          detail: "avc1.4d4028 7680x4320→3840x2160",
        },
      });
      await fileRun;
      await flush();
      expect(t.transports).toHaveLength(1);
    } finally {
      t.detach();
    }
  });
});
