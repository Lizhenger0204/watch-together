import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SegmentStore } from "../host/segment-store";
import { openSource } from "../host/source-model";
import { SegFlag } from "../segment/segtable";
import { TranscodeError } from "./codec-setup";
import {
  FALLBACK_TARGET,
  TranscodeManager,
  trialVideoBitrate,
} from "./manager";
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
  it("does not start a trial while the room quality is the original", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const manager = new TranscodeManager(() => 9);
    const changed = vi.fn();
    manager.onChange = changed;
    manager.setTarget({
      targetHeight: null,
      level: "source",
      allowOriginal: true,
      maxBitrate: 40_000_000,
    });
    manager.setSource(m, new SegmentStore(m));
    expect(manager.required()).toBe(false);
    expect(manager.pending).toBe(false);
    expect(manager.source).toBeNull();
    // 估計值用降階目標（1080P 高畫質，受 8 Mbps 約束），不是原片的 40 Mbps。
    expect(manager.bitrate).toBeGreaterThanOrEqual(
      FALLBACK_TARGET.maxVideoBitrate,
    );
    expect(manager.bitrate).toBeLessThan(
      FALLBACK_TARGET.maxVideoBitrate + 1_000_000,
    );
  });

  it("starts on demand and reports unavailable when the encoder cannot be built", async () => {
    const m = await model("h264-aac.mp4");
    const manager = new TranscodeManager(() => 9);
    manager.setTarget({
      targetHeight: null,
      level: "source",
      allowOriginal: true,
      maxBitrate: 40_000_000,
    });
    manager.setSource(m, new SegmentStore(m));
    // Node 沒有 OffscreenCanvas／WebCodecs：建立轉碼器失敗 ⇒ 不能用，呼叫端改第三層。
    expect(manager.demand()).toBe(false);
    expect(manager.available).toBe(false);
    expect(manager.bitrate).toBeNull();
  });

  it("starts the trial right away when the room quality is below the source", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const manager = new TranscodeManager(() => 9);
    manager.setTarget({
      targetHeight: 1080,
      level: "standard",
      allowOriginal: true,
      maxBitrate: 8_000_000,
    });
    manager.setSource(m, new SegmentStore(m));
    expect(manager.required()).toBe(true);
    // 這裡建不出轉碼器，所以直接標成不能用（瀏覽器裡會是 pending）。
    expect(manager.available).toBe(false);
  });

  // BUG-012：不能用的原因要分得出是哪一種情況，並附診斷字串。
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
      allowOriginal: true,
      maxBitrate: 8_000_000,
    };
    const run = async (create: () => TranscodeStore) => {
      const manager = new TranscodeManager(() => 9, create);
      manager.setTarget(below);
      manager.setSource(m, new SegmentStore(m));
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
    expect(ok.source?.tier).toBe("transcode");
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
        allowOriginal: true,
      });
      manager.setSource(m, new SegmentStore(m));
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      return manager;
    };
    const below = await run(1.1999);
    expect(below.issue?.reason).toBe("transcode-trial-slow");
    expect(below.source).toBeNull();
    const at = await run(1.2);
    expect(at.issue).toBeNull();
    expect(at.source?.tier).toBe("transcode");
  });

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
        allowOriginal: true,
        maxBitrate: 8_000_000,
      });
      manager.setSource(m, new SegmentStore(m));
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
      allowOriginal: true,
      maxBitrate: 8_000_000,
    });
    manager.setSource(m, new SegmentStore(m));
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

  it("allowOriginal = false 時原片等級也強制第二層，以超高畫質 QP 轉並受上傳安全上限約束（T-151、T-152）", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const targets: TranscodeTarget[] = [];
    const store = {
      mime: 'video/mp4; codecs="avc1.640033"',
      trial: async () => 2.5,
      startMonitor() {},
      close() {},
      measuredVideoBitrate: 60_000_000,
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
      targetHeight: null,
      level: "source",
      allowOriginal: false,
      maxBitrate: 40_000_000,
    });
    manager.setSource(m, new SegmentStore(m));
    expect(manager.required()).toBe(true);
    await vi.waitFor(() => expect(manager.pending).toBe(false));
    expect(manager.source?.tier).toBe("transcode");
    expect(targets[0]).toMatchObject({ height: 2160, level: "ultra", qp: 18 });
    // 20 Mbps × 0.7 × 0.8 ÷ 1.1 ≈ 10.18 Mbps，扣掉音軌。
    const cap = targets[0]!.maxVideoBitrate;
    expect(cap).toBeLessThan(10_200_000);
    expect(cap).toBeGreaterThan(9_000_000);
    // 預估位元率：試轉實測 60 Mbps 被安全上限夾住。
    expect(manager.source?.videoBitrate).toBe(cap);
    expect(manager.source?.videoLevel).toBe("ultra");
    // 播放中實測變動不到 15%（仍被安全上限夾住）：預估不變、不重新分配。
    store.onBitrate?.();
    expect(estimates).toBe(0);
    // 改上傳頻寬只更新上限，不重新試轉。
    manager.setUploadBps(100_000_000);
    expect(store.setMaxVideoBitrate).toHaveBeenCalledWith(expect.any(Number));
    expect(targets).toHaveLength(1);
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
      allowOriginal: false,
    });
    manager.setSource(m, new SegmentStore(m));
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

  it("15% 的基準是最後一次實際分配用的估計；明顯下降時標示 lower", async () => {
    // 4K「標準」參考 20 Mbps，試轉實測 20 Mbps ⇒ 預估 20 Mbps（低於安全上限，不被夾住）。
    const { manager, store } = await started(
      20e6,
      Promise.resolve(2.5),
      "standard",
    );
    try {
      await vi.waitFor(() => expect(manager.source).not.toBeNull());
      const calls: [boolean, boolean][] = [];
      manager.onEstimate = (rebalance, lower) => calls.push([rebalance, lower]);
      const start = manager.source!.videoBitrate!;
      const measure = (bps: number) => {
        store.measuredVideoBitrate = bps;
        store.onBitrate?.();
      };
      measure(start * 1.1); // 比試轉高 10%：不分配
      measure(start * 1.2); // 比上一段只高 9%，比試轉高 20%：分配
      expect(calls).toEqual([
        [false, false],
        [true, false],
      ]);
      manager.noteAllocated(); // 引擎用 1.2 倍分配過
      measure(start * 0.9); // 參考值夾回 20 Mbps，比 1.2 倍低 17%：分配且 lower
      expect(calls.at(-1)).toEqual([true, true]);
    } finally {
      manager.close();
    }
  });
});
