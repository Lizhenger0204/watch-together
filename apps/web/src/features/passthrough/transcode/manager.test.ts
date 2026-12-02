import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SegmentStore } from "../host/segment-store";
import { openSource } from "../host/source-model";
import { SegFlag } from "../segment/segtable";
import { TranscodeError } from "./codec-setup";
import { FALLBACK_TARGET, TranscodeManager } from "./manager";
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
    manager.setTarget({ targetHeight: null, maxBitrate: 40_000_000 });
    manager.setSource(m, new SegmentStore(m));
    expect(manager.required()).toBe(false);
    expect(manager.pending).toBe(false);
    expect(manager.source).toBeNull();
    // 估計值用降階目標（8 Mbps），不是原片的 40 Mbps。
    expect(manager.bitrate).toBeGreaterThanOrEqual(FALLBACK_TARGET.bitrate);
    expect(manager.bitrate).toBeLessThan(FALLBACK_TARGET.bitrate + 1_000_000);
  });

  it("starts on demand and reports unavailable when the encoder cannot be built", async () => {
    const m = await model("h264-aac.mp4");
    const manager = new TranscodeManager(() => 9);
    manager.setTarget({ targetHeight: null, maxBitrate: 40_000_000 });
    manager.setSource(m, new SegmentStore(m));
    // Node 沒有 OffscreenCanvas／WebCodecs：建立轉碼器失敗 ⇒ 不能用，呼叫端改第三層。
    expect(manager.demand()).toBe(false);
    expect(manager.available).toBe(false);
    expect(manager.bitrate).toBeNull();
  });

  it("starts the trial right away when the room quality is below the source", async () => {
    const m = await model("h264-2160p-aac.mp4");
    const manager = new TranscodeManager(() => 9);
    manager.setTarget({ targetHeight: 1080, maxBitrate: 8_000_000 });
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
        diagnostics: {
          width: 1920,
          height: 1080,
          decoder: "hardware",
          encoder: "software",
        },
      }) as unknown as TranscodeStore;
    const below = { targetHeight: 1080, maxBitrate: 8_000_000 };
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
            close() {},
            diagnostics: null,
          }) as unknown as TranscodeStore,
      );
      manager.setTarget({ targetHeight: 1080, maxBitrate: 8_000_000 });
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
      manager.setTarget({ targetHeight: 1080, maxBitrate: 8_000_000 });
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
      close: () => {},
      onTooSlow: null,
      onRegenerate: null,
    } as unknown as TranscodeStore;
    const manager = new TranscodeManager(
      () => 9,
      () => fakeStore,
    );
    manager.setTarget({ targetHeight: 1080, maxBitrate: 8_000_000 });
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
});
