import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeerPace } from "./peer-pace";
import type { SegRow } from "../segment/segtable";
import type { ViewerMessage } from "../protocol/messages";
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

  it("fast-fills a new epoch, sends 1.0× between the watermarks, pauses at LEAD_S, and rebalances on fill changes", async () => {
    let changes = 0;
    const h = harness("direct", undefined, { onChange: () => changes++ });
    h.session.setSource(await source());
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    const sender = senderOf(h.session);
    // 沒有預算分配：快速補只受單通道 100 Mbps 限制。
    expect(sender.capBps).toBe(100_000_000);
    expect(sender.paceMode).toBe("fill");
    expect(h.session.catchingUp).toBe(true);
    // 低位元率測試片：LEAD_S = 20 秒、下限 10 秒。
    const trace: string[] = [];
    const filling: boolean[] = [];
    for (const ahead of [2, 9.99, 10, 10.5, 14, 20, 15, 9.7]) {
      h.send({ ...status(ahead), aligned: false });
      await flush();
      trace.push(sender.paceMode);
      filling.push(h.session.catchingUp);
    }
    expect(trace).toEqual([
      "fill",
      "fill",
      "steady",
      "steady",
      "steady",
      "pause",
      "steady",
      "fill",
    ]);
    expect(filling).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    // 進出快速補各一次就重新分配一次預算（其他人才能分用剩下的）。
    const before = changes;
    h.send({ ...status(12), aligned: false });
    await flush();
    expect(changes).toBe(before + 1);
    // 舊 epoch 的 status 不影響配速。
    h.send({ ...status(0, 0), aligned: false });
    await flush();
    expect(sender.paceMode).toBe("steady");
  });

  it("halves LEAD_BYTES on quota so high-bitrate watermarks shrink in step with the viewer", async () => {
    const h = harness("direct");
    const src = await source();
    // 模擬 40 Mbps 片源：預設 LEAD_S ≈ 16.8 秒；一次 quota 後 40 MiB → LEAD_S ≈ 8.4 秒。
    h.session.setSource({ ...src, bitrate: 40_000_000 });
    h.send(hello);
    h.send({ type: "probeResult", config: 1, video: true, audio: true });
    await until(h.received, "segtable");
    h.send({ type: "ready", config: 1, epoch: 1 });
    await until(h.received, "position");
    const sender = senderOf(h.session);

    h.send({ ...status(9), aligned: true });
    await flush();
    expect(sender.paceMode).toBe("fill");

    h.send({ type: "quota", config: 1, epoch: 1 });
    h.send({ ...status(8.5), aligned: true });
    await flush();
    expect(sender.paceMode).toBe("pause");
    expect(h.session.catchingUp).toBe(false);
  });

  it("uses the budget ceiling for fast fill and for the entry estimate (rateHint)", async () => {
    const h = await serving(30_000_000);
    expect(senderOf(h.session).capBps).toBe(30_000_000);
    expect(senderOf(h.session).paceMode).toBe("fill");
    const position = h.received.find((m) => m.type === "position");
    expect(position).toMatchObject({ rateHint: 30_000_000 });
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
        // 預算很緊：快速補只比片源快 5%。
        rateBps: 1.05 * src.bitrate,
        hostRate,
      })!;
    // 跳轉中（沒按暫停）：從 Kp 追不上，改挑未來入口。
    expect(rows[plan(1).entry]![0]).toBeGreaterThan(6.1);
    // 真的暫停：只看 Kp。
    expect(rows[plan(0).entry]![0]).toBeLessThanOrEqual(6.1);
  });
});

it("admits only the playback-unlocking request at the quota-reduced high watermark", () => {
  const tracker = new PeerPace();
  const bitrate = 60_000_000;
  for (const epoch of [1, 2]) {
    tracker.enterNewEpoch();
    expect(tracker.onQuota({ config: 1, epoch }, 1, epoch)).toBe("ok");
  }
  tracker.enterNewEpoch();
  const rows: SegRow[] = [
    [0, 2, 1],
    [2, 4, 0],
    [4, 6, 0],
  ];
  expect(
    tracker.update(
      {
        ...status(3, 3),
        state: "buffering",
        aheadBytes: 8_000_000,
        reservedBytes: 2_000_000,
        need: { from: 3, to: 4, initBytes: 0 },
      },
      bitrate,
    ).mode,
  ).toBe("pause");
  expect(tracker.permits(1, rows)).toBe(true);
  expect(tracker.permits(2, rows)).toBe(false);
  tracker.update(
    {
      ...status(3, 3),
      aheadBytes: 24 * 1024 * 1024,
      reservedBytes: 1,
      need: { from: 3, to: 4, initBytes: 0 },
    },
    bitrate,
  );
  expect(tracker.permits(1, rows)).toBe(false);
});
