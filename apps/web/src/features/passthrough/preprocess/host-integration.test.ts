import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PassthroughHost } from "../host/engine";
import {
  answerUntilConfig,
  BELOW,
  fakeStore,
  waitFor,
} from "../host/engine.fallback.fixtures";
import { realEnv } from "../host/engine-view";
import { harness, hello } from "../host/peer-session.fixtures";
import type { SourceModel } from "../host/source-model";
import type { TranscodeTarget } from "../transcode/slot-encoder";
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

describe("PassthroughHost 開播前預處理整合（passthrough-preprocess.md §3–§6）", () => {
  it("預處理期間收看者不被推到第三層；完成後用 4K 模型試轉並在診斷帶上原片尺寸與 pre=3840x2160", async () => {
    const gate = deferred<PreprocessResult>();
    const dispose = vi.fn().mockResolvedValue(undefined);
    let reportProgress!: (p: PreprocessProgress) => void;
    const receivedModels: SourceModel[] = [];
    const receivedTargets: TranscodeTarget[] = [];

    const host = new PassthroughHost(
      {
        ...realEnv(),
        shouldPreprocess: async () => true,
        preprocess: async (model, opts) => {
          // 模擬原片為 8K H.264，預處理產出 4K 版本。
          if (model.video.entry.kind === "video") {
            model.video.entry.width = 7680;
            model.video.entry.height = 4320;
          }
          reportProgress = opts.onProgress!;
          const out = await gate.promise;
          return out.ok ? { ...out, model: make4kModel(model) } : out;
        },
      },
      (model, target) => {
        receivedModels.push(model);
        receivedTargets.push(target);
        // 模擬試轉過慢，藉以檢驗 TranscodeManager 診斷字串含原片 8K 資訊與 pre=3840x2160。
        return fakeStore({ trialSpeed: 0.5 }).store;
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

      // 處理中進來一位收看者：停在 pending，不被推到第三層。
      const h = harness("direct");
      host.hook.onPeerLink(h.link);
      h.send(hello);
      await new Promise((r) => setTimeout(r, 30));
      expect(h.received.filter((m) => m.type === "config")).toEqual([]);
      expect(Object.values(host.getView().tiers)).toEqual(["pending"]);

      reportProgress({
        percent: 42,
        remainingSeconds: 720,
        width: 3840,
        height: 2160,
      });
      expect(host.getView().preprocessing).toEqual({
        percent: 42,
        remainingSeconds: 720,
        width: 3840,
        height: 2160,
      });

      gate.resolve({
        ok: true,
        model: null as unknown as SourceModel,
        width: 3840,
        height: 2160,
        dispose,
      });
      await loading;
      await vi.waitFor(() =>
        expect(host.getView().transcodeIssue).not.toBeNull(),
      );

      expect(host.getView().preprocessing).toBeNull();
      expect(receivedModels).toHaveLength(1);
      expect(receivedTargets[0]?.height).toBe(2160);
      expect(host.getView().transcodeIssue?.detail).toContain("7680x4320→");
      expect(host.getView().transcodeIssue?.detail).toContain("pre=3840x2160");

      // 換片或清除會呼叫 dispose 刪檔。
      await host.setFile(null);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      host.destroy();
    }
  });

  it("房主取消預處理會中止並刪檔，收看者退第三層並帶 transcode-preprocess-cancel；換片重新判斷", async () => {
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
      await new Promise((r) => setTimeout(r, 20));
      expect(h.received.filter((m) => m.type === "config")).toEqual([]);

      host.cancelPreprocess();
      await run1;

      expect(abortedReason).toBe("cancel");
      expect(host.getView().preprocessing).toBeNull();
      expect(host.getView().transcodeIssue?.reason).toBe(
        "transcode-preprocess-cancel",
      );
      const cfg = await waitFor(h.received, "config");
      expect(cfg.tier).toBe("live");
      expect(cfg.reason).toBe("transcode-preprocess-cancel");

      // 換片後重新判斷並完成預處理，收看者可進入第二層轉碼。
      const from = h.received.length;
      await host.setFile(fixture("h264-gop2-30s-aac.mp4"));
      expect(runs).toBe(2);
      const nextCfg = await answerUntilConfig(h, from);
      expect(nextCfg.tier).toBe("transcode");
      expect(host.getView().transcodeIssue).toBeNull();
    } finally {
      host.destroy();
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("預處理進行中換片或清除會中止舊任務並清理", async () => {
    let aborted = false;
    const host = new PassthroughHost({
      ...realEnv(),
      shouldPreprocess: async () => true,
      preprocess: async (_model, opts) => {
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          ok: false,
          issue: { reason: "transcode-preprocess", detail: "aborted" },
        };
      },
    });

    const first = host.setFile(fixture("h264-2160p-aac.mp4"));
    await vi.waitFor(() => expect(host.getView().preprocessing).not.toBeNull());
    await host.setFile(null);
    await first;
    expect(aborted).toBe(true);
    expect(host.getView().preprocessing).toBeNull();
    expect(host.getView().transcodeIssue).toBeNull();
    host.destroy();
  });
});
