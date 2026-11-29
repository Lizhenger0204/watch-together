import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SegmentStore } from "../host/segment-store";
import { openSource } from "../host/source-model";
import { FALLBACK_TARGET, TranscodeManager } from "./manager";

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
});
