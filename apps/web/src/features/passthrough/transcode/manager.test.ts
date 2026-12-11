import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openSource } from "../host/source-model";
import { SegFlag } from "../segment/segtable";
import { DecoderSlotError, TranscodeError } from "./codec-setup";
import { TranscodeManager, trialVideoBitrate } from "./manager";
import type { TranscodeTarget } from "./slot-encoder";
import type { TranscodeStore } from "./transcode-store";

// T-144 複審必修 3：只在需要時試轉；「原片」畫質下第二層用降階目標。
async function model(name: string) {
  const blob = new Blob([
    readFileSync(resolve(process.cwd(), "e2e/fixtures", name)),
  ]);
  const opened = await openSource(blob);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.model;
}

describe("TranscodeManager", () => {
  it("records why Tier 2 cannot be used", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const fake = (trial: () => Promise<number>) =>
      ({
        mime: 'video/mp4; codecs="avc1.64002a"',
        trial,
        close() {},
        measuredVideoBitrate: null,
        startMonitor() {},
        onBitrate: null,
        diagnostics: {
          width: 1920,
          height: 1080,
          decoder: "hardware",
          encoder: "software",
          mode: "variable",
          qp: null,
        },
      }) as unknown as TranscodeStore;
    const below = {
      targetHeight: 1080,
      level: "standard" as const,
      maxBitrate: 8_000_000,
    };
    const run = async (create: () => TranscodeStore) => {
      const manager = new TranscodeManager(() => 9, create);
      manager.setTarget(below);
      manager.setSource(m);
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      return manager;
    };

    const slow = await run(() => fake(async () => 0.75));
    expect(slow.issue?.reason).toBe("transcode-trial-slow");
    expect(slow.issue?.detail).toContain("speed=0.75x");
    expect(slow.issue?.detail).toContain("3840x2160→1920x1080");
    expect(slow.issue?.detail).toContain("dec=hardware enc=software");

    const encoder = await run(() =>
      fake(() =>
        Promise.reject(new TranscodeError("encoder", "NotSupportedError")),
      ),
    );
    expect(encoder.issue?.reason).toBe("transcode-encoder");
    expect(encoder.issue?.detail).toContain("err=NotSupportedError");

    const decoder = await run(() => {
      throw new TranscodeError("decoder", "missing-api");
    });
    expect(decoder.issue?.reason).toBe("transcode-decoder");
    expect(decoder.issue?.detail).toContain("err=missing-api");

    const other = await run(() => {
      throw new ReferenceError("OffscreenCanvas is not defined");
    });
    expect(other.issue?.reason).toBe("transcode-unavailable");
    expect(other.issue?.detail).toContain("err=ReferenceError");

    // 診斷不帶錯誤訊息原文（可能含檔名等自由字串），只帶固定代碼。
    const leaky = await run(() =>
      fake(() =>
        Promise.reject(new Error("D:\\電影\\私人片.mkv: decode failed")),
      ),
    );
    expect(leaky.issue?.reason).toBe("transcode-error");
    expect(leaky.issue?.detail).toContain("err=Error");
    expect(leaky.issue?.detail).not.toMatch(/私人片|mkv|decode failed/);

    const named = await run(() =>
      fake(() =>
        Promise.reject(
          Object.assign(new Error("private file"), { name: "PrivateMovie" }),
        ),
      ),
    );
    expect(named.issue?.detail).toContain("err=Error");
    expect(named.issue?.detail).not.toContain("PrivateMovie");

    const ok = await run(() => fake(async () => 3));
    expect(ok.issue).toBeNull();
    expect(ok.source).not.toBeNull();
  });

  it("uses 1.2× as the exact trial threshold (E2E only checks the outcome)", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const run = async (speed: number) => {
      const manager = new TranscodeManager(
        () => 9,
        () =>
          ({
            mime: 'video/mp4; codecs="avc1.64002a"',
            trial: async () => speed,
            startMonitor() {},
            close() {},
            diagnostics: null,
          }) as unknown as TranscodeStore,
      );
      manager.setTarget({
        targetHeight: 1080,
        maxBitrate: 8_000_000,
        level: "source",
      });
      manager.setSource(m);
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      return manager;
    };
    const below = await run(1.1999);
    expect(below.issue?.reason).toBe("transcode-trial-slow");
    expect(below.source).toBeNull();
    const at = await run(1.2);
    expect(at.issue).toBeNull();
    expect(at.source).not.toBeNull();
  });

  it.each([
    { received: 0, reason: "decoder-no-output" },
    { received: 21, reason: "decoder-incomplete" },
  ])(
    "keeps slot diagnostics for $reason after the trial",
    async ({ received, reason }) => {
      const m = await model("h264-2160p-aac.mp4");
      const store = {
        mime: 'video/mp4; codecs="avc1.64002a"',
        trial: async () => 6.97,
        startMonitor() {},
        close() {},
        diagnostics: null,
        onEncodeError: null as TranscodeStore["onEncodeError"],
      };
      const manager = new TranscodeManager(
        () => 9,
        () => store as unknown as TranscodeStore,
      );
      manager.setTarget({
        targetHeight: 1080,
        maxBitrate: 8_000_000,
        level: "low",
      });
      manager.setSource(m);
      await vi.waitFor(() => expect(manager.source).not.toBeNull());
      store.onEncodeError?.(
        new DecoderSlotError({
          index: 123,
          received,
          expected: 48,
          from: 240.5,
          to: 242.5,
          completion: "timeout",
        }),
      );
      expect(manager.issue?.reason).toBe(`transcode-${reason}`);
      expect(manager.issue?.detail).toContain(
        `speed=6.97x err=${reason} slot=123 frames=${received}/48 t=240.500-242.500s end=timeout`,
      );
    },
  );

  it("times out a trial after 15 seconds", async () => {
    vi.useFakeTimers();
    try {
      const m = await model("h264-2160p-aac.mp4");
      const manager = new TranscodeManager(
        () => 9,
        () =>
          ({
            mime: null,
            trial: () => new Promise<number>(() => {}),
            close() {},
          }) as unknown as TranscodeStore,
      );
      manager.setTarget({
        targetHeight: 1080,
        level: "standard",
        maxBitrate: 8_000_000,
      });
      manager.setSource(m);
      expect(manager.pending).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(manager.pending).toBe(false);
      expect(manager.issue?.reason).toBe("transcode-timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks every row as an entry segment in the transcoded model", async () => {
    const m = await model("h264-2160p-aac.mp4");
    expect(m.plan.rows.length).toBeGreaterThan(1);
    expect(m.plan.rows[1]![2] & SegFlag.entry).toBe(0);
    const fakeStore = {
      mime: 'video/mp4; codecs="avc1.640028"',
      trial: async () => 2.5,
      startMonitor: () => {},
      close: () => {},
      measuredVideoBitrate: null,
      onTooSlow: null,
      onRegenerate: null,
      onBitrate: null,
    } as unknown as TranscodeStore;
    const manager = new TranscodeManager(
      () => 9,
      () => fakeStore,
    );
    manager.setTarget({
      targetHeight: 1080,
      level: "standard",
      maxBitrate: 8_000_000,
    });
    manager.setSource(m);
    await new Promise((r) => setImmediate(r));
    expect(manager.source).not.toBeNull();
    expect(
      manager.source!.model.plan.rows.every(
        (row) => (row[2] & SegFlag.entry) !== 0,
      ),
    ).toBe(true);
    // 不可污染原始片源的片段表。
    expect(m.plan.rows[1]![2] & SegFlag.entry).toBe(0);
  });

  it("原片等級沿用解析度與 FPS，以 QP 18 起試且上限受片源與上傳約束", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const targets: TranscodeTarget[] = [];
    const store = {
      mime: 'video/mp4; codecs="avc1.640033"',
      trial: async () => 2.5,
      startMonitor() {},
      close() {},
      measuredVideoBitrate: 0,
      actualBitrate: 12_128_000,
      diagnostics: { width: 0, height: 0, mode: "quantizer", qp: 18 },
      setMaxVideoBitrate: vi.fn(),
      onTooSlow: null,
      onRegenerate: null,
      onBitrate: null as (() => void) | null,
    };
    const manager = new TranscodeManager(
      () => 9,
      (_model, target) => {
        targets.push(target);
        return store as unknown as TranscodeStore;
      },
    );
    let estimates = 0;
    manager.onEstimate = () => estimates++;
    manager.setUploadBps(20_000_000);
    manager.setTarget({
      targetHeight: 720,
      maxFramerate: 24,
      level: "source",
      maxBitrate: 40_000_000,
    });
    manager.setSource(m);
    await vi.waitFor(() => expect(manager.pending).toBe(false));
    expect(manager.source).not.toBeNull();
    expect(targets[0]).toMatchObject({
      height: 2160,
      level: "ultra",
      qp: 18,
      maxFramerate: null,
    });
    const { sourceVideoCap, maxVideoBitrate, levelVideoCap } = targets[0]!;
    expect(levelVideoCap).toBe(sourceVideoCap);
    expect(sourceVideoCap).toBeLessThan(m.bitrate);
    expect(sourceVideoCap).toBeLessThan(8_000_000);
    expect(manager.source?.model.video.frameRate).toBe(m.video.frameRate);
    expect(manager.source?.videoBitrate).toBe(sourceVideoCap);
    expect(manager.source?.videoLevel).toBe("ultra");
    // 局部高於原片平均時仍回報實測，讓 TURN 閘門能看到已超過 8 Mbps。
    store.measuredVideoBitrate = 9_000_000;
    store.onBitrate?.();
    expect(manager.source?.videoBitrate).toBe(9_000_000);
    expect(estimates).toBe(1);
    store.measuredVideoBitrate = 60_000_000;
    store.onBitrate?.();
    expect(manager.source?.videoBitrate).toBe(maxVideoBitrate);
    // 改上傳頻寬只更新上限，不重新試轉。
    manager.setUploadBps(100_000_000);
    expect(store.setMaxVideoBitrate).toHaveBeenCalledWith(expect.any(Number));
    expect(targets).toHaveLength(1);
  });

  it("T-154：四個等級的片段預算 = min(片源影像 × 百分比, 換算表)", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const targets: TranscodeTarget[] = [];
    const store = {
      mime: 'video/mp4; codecs="avc1.64002a"',
      trial: async () => 2.5,
      startMonitor() {},
      close() {},
      measuredVideoBitrate: null,
      diagnostics: { width: 0, height: 0, mode: "quantizer", qp: 26 },
      setMaxVideoBitrate: vi.fn(),
      onTooSlow: null,
      onRegenerate: null,
      onBitrate: null,
    };
    const manager = new TranscodeManager(
      () => 1,
      (_model, target) => {
        targets.push(target);
        return store as unknown as TranscodeStore;
      },
    );
    manager.setSource(m);
    for (const [level, share] of [
      ["low", 0.3],
      ["standard", 0.45],
      ["high", 0.6],
      ["ultra", 0.8],
    ] as const) {
      manager.setTarget({ targetHeight: 1080, level, maxBitrate: 8e6 });
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      const target = targets.at(-1)!;
      // 測試片影像約 1.6 Mbps（扣音軌），遠低於 1080P 換算表 ⇒ 由百分比決定。
      expect(target.sourceVideoCap).toBeUndefined();
      expect(target.levelVideoCap).toBeLessThan(m.bitrate * share);
      expect(target.levelVideoCap).toBeGreaterThan(m.bitrate * share * 0.9);
      expect(target.bitrate).toBe(target.levelVideoCap);
      expect(manager.source?.videoBitrate).toBe(target.levelVideoCap);
    }
    manager.close();
  });

  it("預估位元率取等級參考值與試轉實測的較大者（片頭黑畫面不低估）", () => {
    const target = {
      height: 1080,
      level: "standard" as const,
      qp: 26,
      bitrate: 8_000_000,
      maxVideoBitrate: 50_000_000,
    };
    expect(trialVideoBitrate(target, 500_000)).toBe(8_000_000);
    expect(trialVideoBitrate(target, 14_000_000)).toBe(14_000_000);
    expect(trialVideoBitrate(target, null)).toBe(8_000_000);
    expect(
      trialVideoBitrate({ ...target, maxVideoBitrate: 6_000_000 }, null),
    ).toBe(6_000_000);
  });
});

describe("TranscodeManager 播放中預估（T-151 第三輪複審）", () => {
  async function started(
    measured: number,
    trial: Promise<number>,
    level: "standard" | "ultra" = "ultra",
  ) {
    const m = await model("h264-2160p-aac.mp4");
    const store = {
      mime: 'video/mp4; codecs="avc1.640033"',
      trial: () => trial,
      startMonitor() {},
      close() {},
      measuredVideoBitrate: measured,
      diagnostics: null,
      setMaxVideoBitrate: vi.fn(),
      onBitrate: null as (() => void) | null,
    };
    const manager = new TranscodeManager(
      () => 1,
      () => store as unknown as TranscodeStore,
    );
    manager.setTarget({
      targetHeight: null,
      maxBitrate: 45e6,
      level,
    });
    manager.setSource(m);
    return { manager, store };
  }

  it("試轉期間改上傳頻寬：第一份第二層預估用試轉完成當下的安全上限", async () => {
    let complete!: (speed: number) => void;
    const trial = new Promise<number>((resolve) => (complete = resolve));
    const { manager, store } = await started(37e6, trial);
    try {
      expect(manager.pending).toBe(true);
      manager.setUploadBps(20e6);
      const [cap] = store.setMaxVideoBitrate.mock.calls[0]!;
      complete(2.5);
      await vi.waitFor(() => expect(manager.source).not.toBeNull());
      expect(manager.source?.videoBitrate).toBe(cap);
    } finally {
      manager.close();
    }
  });

  it("15% 的基準是最後一次實際分配用的估計；下降 ≥ 15% 也重新分配", async () => {
    // 4K「標準」參考 20 Mbps，試轉實測 20 Mbps ⇒ 預估 20 Mbps（低於安全上限，不被夾住）。
    const { manager, store } = await started(
      20e6,
      Promise.resolve(2.5),
      "standard",
    );
    try {
      await vi.waitFor(() => expect(manager.source).not.toBeNull());
      const calls: boolean[] = [];
      manager.onEstimate = (rebalance) => calls.push(rebalance);
      const start = manager.source!.videoBitrate!;
      const measure = (bps: number) => {
        store.measuredVideoBitrate = bps;
        store.onBitrate?.();
      };
      measure(start * 1.1); // 比試轉高 10%：不分配
      measure(start * 1.2); // 比上一段只高 9%，比試轉高 20%：分配
      expect(calls).toEqual([false, true]);
      manager.noteAllocated(); // 引擎用 1.2 倍分配過
      measure(start * 0.9); // 參考值夾回 20 Mbps，比 1.2 倍低 17%：分配
      expect(calls.at(-1)).toBe(true);
    } finally {
      manager.close();
    }
  });
});
