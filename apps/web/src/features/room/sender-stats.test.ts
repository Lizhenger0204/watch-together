import { describe, expect, test, vi } from "vitest";
import { browserTimers } from "./host-session-types";
import { SenderStats } from "./sender-stats";

const sample = (bitrateKbps: number) => ({
  bitrateKbps,
  framesPerSecond: 30,
  qualityLimitationReason: "none" as const,
});

function create() {
  const changed = vi.fn();
  const stats = new SenderStats({
    timers: browserTimers,
    now: () => 0,
    changed,
  });
  return { stats, changed };
}

describe("SenderStats：房主即時顯示的實際送出位元率（T-151）", () => {
  test("加總各 sender 最近一次取樣（全部收看者），換成 bps；變了才通知", () => {
    const { stats, changed } = create();
    expect(stats.sendBps).toBeNull();
    stats.observe("a", sample(4200), 30);
    stats.observe("b", sample(6100.4), 30);
    expect(stats.sendBps).toBe(10_300_400);
    expect(changed).toHaveBeenCalledTimes(2);
    stats.observe("b", sample(6100.4), 30);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  test("sender 暫停時計 0（不是 null）；全部移除後才是 null", () => {
    const { stats } = create();
    stats.observe("a", sample(4000), 30);
    stats.observe("b", sample(8000), 30);
    stats.observe("b", sample(0), 30);
    expect(stats.sendBps).toBe(4_000_000);
    stats.removeSender("a");
    expect(stats.sendBps).toBe(0);
    stats.removeSender("b");
    expect(stats.sendBps).toBeNull();
  });

  test("換畫質（reset）保留送出位元率；拆掉傳輸（clear）才清掉", () => {
    const { stats } = create();
    stats.observe("a", sample(5000), 30);
    stats.reset();
    expect(stats.sendBps).toBe(5_000_000);
    stats.clear();
    expect(stats.sendBps).toBeNull();
  });
});
