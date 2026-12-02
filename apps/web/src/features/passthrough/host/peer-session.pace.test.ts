import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ViewerMessage } from "../protocol/messages";
import { PACE } from "../budget/pace";
import { buildSendRequest, planPosition } from "./peer-request";
import { flush, harness, hello, source, until } from "./peer-session.fixtures";
import type { DataSender } from "./sender";

// 跟著片子走＋小幅追趕（附錄 C §4 條件 1；使用者決定 2026-12-02）。

type Status = Extract<ViewerMessage, { type: "status" }>;
const status = (aheadSeconds: number, epoch = 1): Status => ({
  type: "status",
  config: 1,
  epoch,
  presentedTime: 1,
  aligned: true,
  reservedBytes: 0,
  receivedBytes: 0,
  appendedBytes: 0,
  aheadBytes: 0,
  aheadSeconds,
  buffered: { video: [], audio: [] },
  state: "playing",
  driftMs: 0,
  seekId: 0,
  lagMs: 0,
  readyWaitId: null,
  nextIndex: { video: 0, audio: 0 },
});
const senderOf = (session: unknown) =>
  (session as { sender: DataSender | null }).sender!;

describe("HostPeerSession pacing", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }),
  );
  afterEach(() => vi.useRealTimers());

  async function serving(budget?: number) {
    const h = harness("direct", budget);
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    return h;
  }

  it("starts a new epoch at 1.05×, drops to 1.0× once ahead reaches min(10 s, LEAD_S), and re-enters below it", async () => {
    const h = await serving();
    const sender = senderOf(h.session);
    // 沒有預算分配：只有 100 Mbps 通道上限。
    expect(sender.capBps).toBe(Infinity);
    expect(sender.paceFactor).toBe(PACE.catchup);
    const trace: number[] = [];
    for (const ahead of [2, 9.9, 10, 14, 9.7, 11]) {
      h.send(status(ahead));
      await flush();
      trace.push(sender.paceFactor);
    }
    expect(trace).toEqual([1.05, 1.05, 1, 1, 1.05, 1]);
    // 舊 epoch 的 status 不影響配速。
    h.send(status(0, 0));
    await flush();
    expect(sender.paceFactor).toBe(1);
  });

  it("uses the budget as a ceiling and keeps 1.05 × b for the entry estimate (rateHint)", async () => {
    const h = await serving(30_000_000);
    const src = await source();
    expect(senderOf(h.session).capBps).toBe(30_000_000);
    const position = h.received.find((m) => m.type === "position");
    expect(position).toMatchObject({
      rateHint: Math.round(Math.min(30_000_000, 1.05 * src.bitrate)),
    });
  });

  it("tags each request with its slot's local bitrate b_k, and the average b for INIT", async () => {
    const src = await source();
    const h = await serving();
    const sender = senderOf(h.session);
    const { rows, video, audio } = src.model.plan;
    const req = (index: number | null, track: 0 | 1) =>
      buildSendRequest(
        {
          type: "req",
          config: 1,
          epoch: 1,
          reqId: 99,
          index,
          track,
          pieces: [0, 1],
        },
        { source: src, sender, epoch: 1, gateOpen: true },
      );
    const k = 3;
    const expected =
      ((video[k]!.bytes + (audio?.[k]?.bytes ?? 0)) * 8) /
      (rows[k]![1] - rows[k]![0]);
    for (const track of [0, 1] as const) {
      const checked = req(k, track);
      expect(checked.ok && checked.request.localBps).toBeCloseTo(expected);
    }
    const init = req(null, 0);
    expect(init.ok && init.request.localBps).toBe(src.bitrate);
    // 平均位元率與各段不同：證明不是用全片平均。
    const rates = rows.map(
      (row, i) =>
        ((video[i]!.bytes + (audio?.[i]?.bytes ?? 0)) * 8) / (row[1] - row[0]),
    );
    expect(Math.max(...rates) / Math.min(...rates)).toBeGreaterThan(1.05);
  });

  it("picks a future entry while the host is seeking (not paused), and Kp only when it is really paused", async () => {
    const src = await source();
    const rows = src.model.plan.rows;
    const state = {
      type: "state" as const,
      config: 1,
      seekId: 1,
      playing: false,
      ended: false,
      mediaTime: 6.1,
      hostClock: 0,
      rate: 1,
      seekTarget: 6.1,
      waitId: null,
      waitingFor: [],
    };
    const plan = (hostRate: number) =>
      planPosition({
        source: src,
        state,
        hostClock: 0,
        memberId: "viewer",
        rateBps: PACE.catchup * src.bitrate,
        hostRate,
      })!;
    // 跳轉中（沒按暫停）：從 Kp 以 1.05 倍追不上，改挑未來入口。
    expect(rows[plan(1).entry]![0]).toBeGreaterThan(6.1);
    // 真的暫停：只看 Kp。
    expect(rows[plan(0).entry]![0]).toBeLessThanOrEqual(6.1);
  });
});
