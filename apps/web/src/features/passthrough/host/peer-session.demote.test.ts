import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_TIMEOUTS, type PeerSource } from "./peer-session";
import { harness, hello, source, until } from "./peer-session.fixtures";

// 降一層（附錄 B §4 第 6 步、C §3、I）：第一層 → 可用的第二層 → 第三層（T-144 複審必修 3、4、6）。

async function serving(next: () => PeerSource | null | "wait") {
  const original = await source();
  const h = harness("direct", undefined, { nextSource: () => next() });
  h.session.setSource(original);
  h.send(hello);
  h.send({ type: "probeResult", config: 1, video: true, audio: true });
  await until(h.received, "segtable");
  return { h, original };
}

describe("HostPeerSession demote", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }),
  );
  afterEach(() => vi.useRealTimers());

  it("moves a viewer whose MSE failed to the transcode source instead of RTP", async () => {
    const transcode = { tier: "transcode", config: 2 } as const;
    let next: PeerSource | null = null;
    const { h, original } = await serving(() => next);
    next = { ...original, ...transcode };
    h.send({ type: "fail", config: 1, reason: "mse" });
    expect(h.received.at(-1)).toMatchObject({ type: "probe", config: 2 });
    expect(h.tiers).not.toContain("live:fail-mse");
    expect(h.paused).toEqual([]);
  });

  it("falls back to RTP when no lower tier is available, and for a position failure", async () => {
    const a = await serving(() => null);
    a.h.send({ type: "fail", config: 1, reason: "append" });
    expect(a.h.received.at(-1)).toMatchObject({
      type: "config",
      tier: "live",
      reason: "fail-append",
    });
    const transcode = { tier: "transcode", config: 2 } as const;
    const b = await serving(() => ({ ...a.original, ...transcode }));
    b.h.send({ type: "fail", config: 1, reason: "position" });
    expect(b.h.received.at(-1)).toMatchObject({ type: "config", tier: "live" });
  });

  it("waits for a pending transcode trial, then falls back when it never arrives", async () => {
    const { h } = await serving(() => "wait");
    h.send({ type: "fail", config: 1, reason: "mse" });
    expect(h.received.at(-1)?.type).not.toBe("config");
    await vi.advanceTimersByTimeAsync(HOST_TIMEOUTS.transcode - 100);
    expect(h.tiers).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.tiers).toEqual(["live:timeout-transcode"]);
  });

  it("counts quota failures for the active epoch and resets the count on a new config", async () => {
    const transcode = { tier: "transcode", config: 2 } as const;
    const { h, original } = await serving(() => null);
    h.send({ type: "ready", config: 1, epoch: 1 });
    h.send({ type: "quota", config: 1, epoch: 1 });
    h.send({ type: "ready", config: 1, epoch: 2 });
    h.send({ type: "quota", config: 1, epoch: 2 });
    h.received.length = 0;
    h.session.setSource({ ...original, ...transcode });
    h.send({ type: "probeResult", config: 2, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 2, epoch: 1 });
    h.tiers.length = 0;
    h.send({ type: "quota", config: 2, epoch: 1 });
    h.send({ type: "ready", config: 2, epoch: 2 });
    h.send({ type: "quota", config: 2, epoch: 1 });
    h.send({ type: "quota", config: 2, epoch: 2 });
    expect(h.tiers).toEqual([]);
    h.send({ type: "ready", config: 2, epoch: 3 });
    h.send({ type: "quota", config: 2, epoch: 3 });
    expect(h.tiers).toEqual(["live:quota"]);
  });

  it("keeps quota failures when retrying the same config", async () => {
    const { h, original } = await serving(() => null);
    h.send({ type: "ready", config: 1, epoch: 1 });
    h.send({ type: "quota", config: 1, epoch: 1 });
    h.send({ type: "ready", config: 1, epoch: 2 });
    h.send({ type: "quota", config: 1, epoch: 2 });
    h.session.fallback("budget");
    h.received.length = 0;
    h.session.retry(original);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    h.send({ type: "quota", config: 1, epoch: 1 });
    expect(h.tiers.at(-1)).toBe("live:quota");
  });
});
