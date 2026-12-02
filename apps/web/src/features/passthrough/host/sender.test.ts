import { describe, expect, it } from "vitest";
import { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { PieceAssembler } from "../protocol/frame";
import { DataSender } from "./sender";

it.each(["cancel", "close and reopen"])(
  "drops old data after %s while waiting for the channel to drain",
  async (operation) => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    channel.bufferedAmount = 2 * 1024 * 1024;
    const sender = new DataSender(channel, 65536, {
      now: () => 0,
      sleep: () => new Promise(() => {}),
    });
    const enqueue = (reqId: number) =>
      sender.enqueue({
        reqId,
        config: 1,
        index: 0,
        track: 0,
        start: 0,
        pieces: [0, 1],
        load: async () => ({ bytes: new Uint8Array(1024), pieces: [] }),
      });
    enqueue(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.onbufferedamountlow).not.toBeNull();
    if (operation === "cancel") sender.cancel(1);
    else {
      sender.setGate(false);
      sender.setGate(true);
    }
    channel.drain();
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.sent).toHaveLength(0);

    enqueue(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.sent).toHaveLength(1);
    expect(sender.sentBytes).toBe(1024);
  },
);

it("caps per-channel pacing rate at 100 Mbps and paces per chunk to prevent SCTP burst stalls", async () => {
  const channel = new FakeRtcDataChannel("pt-data");
  channel.open();
  let now = 1_000;
  const sleeps: number[] = [];
  const sender = new DataSender(channel, 65_536, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  // 模擬 500 Mbps 上傳設定分到 240 Mbps 追趕配速：實際應限速於 100 Mbps，
  // 並逐幀配速（256 KiB 分 5 幀，不一次同步灌入整段）。
  sender.capBps = 240_000_000;
  sender.enqueue({
    reqId: 1,
    config: 1,
    index: 0,
    track: 0,
    start: 0,
    pieces: [0, 1],
    load: async () => ({ bytes: new Uint8Array(256 * 1024), pieces: [] }),
  });
  for (let i = 0; i < 20 && sender.sentBytes < 256 * 1024; i++)
    await new Promise((r) => setImmediate(r));
  expect(sender.sentBytes).toBe(256 * 1024);
  expect(channel.sent.length).toBeGreaterThan(1);
  // 256 KiB 在 100 Mbps 需 ~21 ms（超前寬限 15 ms 後必須 sleep）；若以 240 Mbps 算僅 ~8.7 ms 不會 sleep。
  expect(sleeps.length).toBeGreaterThan(0);
  expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
});

it.each(["cancel", "gate-toggle", "cancel-and-drain"] as const)(
  "finishes the in-progress 256 KiB piece on mid-piece %s so PieceAssembler sees no violation",
  async (mode) => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    let now = 1_000;
    const pendingSleeps: (() => void)[] = [];
    const sender = new DataSender(channel, 65_536, {
      now: () => now,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          pendingSleeps.push(() => {
            now += ms;
            resolve();
          });
        }),
    });
    sender.capBps = 40_000_000;
    const payload1 = new Uint8Array(512 * 1024).fill(0x11);
    const payload2 = new Uint8Array(256 * 1024).fill(0x22);
    sender.enqueue({
      reqId: 1,
      config: 1,
      index: 0,
      track: 0,
      start: 0,
      pieces: [0, 2],
      load: async () => ({ bytes: payload1, pieces: [] }),
    });
    // 跑到第 1 塊送出一部分後進入 pace sleep（40 Mbps、64 KiB 幀約 13.1 ms，送出 2 幀後一定 sleep）。
    for (let i = 0; i < 20 && pendingSleeps.length === 0; i++)
      await new Promise((r) => setImmediate(r));
    expect(channel.sent.length).toBeGreaterThan(0);
    expect(channel.sent.length).toBeLessThan(5);

    if (mode === "cancel") {
      sender.cancel(1);
    } else if (mode === "cancel-and-drain") {
      sender.cancelAndDrain(1);
      expect(channel.sent.every((frame) => typeof frame !== "string")).toBe(
        true,
      );
    } else {
      sender.setGate(false);
      sender.setGate(true);
    }
    sender.enqueue({
      reqId: 2,
      config: 1,
      index: 1,
      track: 0,
      start: 2,
      pieces: [0, 1],
      load: async () => ({ bytes: payload2, pieces: [] }),
    });

    // 推進所有 sleep 直到佇列清空（第 1 塊應送完，不送第 2 塊；接著送 reqId 2 的塊）。
    for (let step = 0; step < 30; step++) {
      const wake = pendingSleeps.shift();
      if (wake) wake();
      await new Promise((r) => setImmediate(r));
    }

    const assembler = new PieceAssembler(65_536, () => ({
      status: "active",
      pieceSize: 256 * 1024,
    }));
    const assembled: { reqId: number; piece: number; byte: number }[] = [];
    let confirmed = false;
    for (const raw of channel.sent) {
      if (typeof raw === "string") {
        expect(mode).toBe("cancel-and-drain");
        expect(JSON.parse(raw)).toEqual({ type: "drained", reqId: 1 });
        expect(assembled.map((item) => item.reqId)).toEqual([1]);
        confirmed = true;
        continue;
      }
      const buf =
        raw instanceof ArrayBuffer
          ? raw
          : (raw as Uint8Array).buffer.slice(
              (raw as Uint8Array).byteOffset,
              (raw as Uint8Array).byteOffset + (raw as Uint8Array).byteLength,
            );
      const res = assembler.push(buf as ArrayBuffer);
      expect(res.type).not.toBe("violation");
      if (res.type === "piece") {
        assembled.push({
          reqId: res.header.reqId,
          piece: res.header.piece,
          byte: res.data[0]!,
        });
      }
    }
    expect(confirmed).toBe(mode === "cancel-and-drain");
    expect(assembled).toEqual([
      { reqId: 1, piece: 0, byte: 0x11 },
      { reqId: 2, piece: 0, byte: 0x22 },
    ]);
  },
);

it("yields pt-data frames while pt-ctl has queued bytes and respects the 256 KiB high-water mark", async () => {
  const channel = new FakeRtcDataChannel("pt-data");
  channel.open();
  const control = { bufferedAmount: 1024 };
  let now = 1_000;
  const wakeups: (() => void)[] = [];
  const sender = new DataSender(
    channel,
    65_536,
    {
      now: () => now,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          wakeups.push(() => {
            now += ms;
            resolve();
          });
        }),
    },
    undefined,
    control,
  );
  sender.capBps = 40_000_000;
  sender.enqueue({
    reqId: 1,
    config: 1,
    index: 0,
    track: 0,
    start: 0,
    pieces: [0, 1],
    load: async () => ({ bytes: new Uint8Array(1024), pieces: [] }),
  });
  for (let i = 0; i < 10 && wakeups.length === 0; i++)
    await new Promise((r) => setImmediate(r));
  // 控制頻道有待送資料時，pt-data 必須禮讓不先送。
  expect(channel.sent).toHaveLength(0);
  control.bufferedAmount = 0;
  wakeups.shift()?.();
  await new Promise((r) => setImmediate(r));
  expect(channel.sent).toHaveLength(1);

  // 高水位降到 256 KiB：超過 256 KiB 即應暫停送出並掛上 bufferedamountlow。
  channel.bufferedAmount = 300 * 1024;
  sender.enqueue({
    reqId: 2,
    config: 1,
    index: 1,
    track: 0,
    start: 2,
    pieces: [0, 1],
    load: async () => ({ bytes: new Uint8Array(1024), pieces: [] }),
  });
  for (let i = 0; i < 10 && !channel.onbufferedamountlow; i++) {
    wakeups.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  expect(channel.onbufferedamountlow).not.toBeNull();
  expect(channel.sent).toHaveLength(1);
  channel.drain();
  await new Promise((resolve) => setImmediate(resolve));
  expect(channel.sent).toHaveLength(2);
});

it("splits low-bitrate pieces into ~100 ms frames so pacing stays smooth without multi-second bursts", async () => {
  const channel = new FakeRtcDataChannel("pt-data");
  channel.open();
  let now = 1_000;
  const sleeps: number[] = [];
  const sender = new DataSender(channel, 65_536, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  // 160 kbps（20 KB/s）：每幀應縮到 ~2000 B（約 100 ms），而不是一次送整塊 32 KiB（1.6 秒暴衝）。
  sender.capBps = 160_000;
  const payload = new Uint8Array(32 * 1024).fill(0x5a);
  sender.enqueue({
    reqId: 1,
    config: 1,
    index: 0,
    track: 0,
    start: 0,
    pieces: [0, 1],
    load: async () => ({ bytes: payload, pieces: [] }),
  });
  for (let i = 0; i < 60 && sender.sentBytes < payload.byteLength; i++)
    await new Promise((r) => setImmediate(r));
  expect(sender.sentBytes).toBe(payload.byteLength);
  expect(channel.sent.length).toBeGreaterThan(10);
  expect(Math.max(...sleeps)).toBeLessThan(200);
  const assembler = new PieceAssembler(65_536, () => ({
    status: "active",
    pieceSize: payload.byteLength,
  }));
  let completed = 0;
  for (const raw of channel.sent) {
    const buf =
      raw instanceof ArrayBuffer
        ? raw
        : (raw as Uint8Array).buffer.slice(
            (raw as Uint8Array).byteOffset,
            (raw as Uint8Array).byteOffset + (raw as Uint8Array).byteLength,
          );
    const res = assembler.push(buf as ArrayBuffer);
    expect(res.type).not.toBe("violation");
    if (res.type === "piece") completed++;
  }
  expect(completed).toBe(1);
});

describe("double watermark modes (appendix C §4 condition 1, user decision 2026-12-02)", () => {
  async function elapsedFor(
    setup: (sender: DataSender) => void,
    requests: { localBps?: number; bytes: number }[],
  ) {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    let now = 1_000;
    const sender = new DataSender(channel, 65_536, {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    setup(sender);
    const total = requests.reduce((sum, r) => sum + r.bytes, 0);
    requests.forEach((r, i) =>
      sender.enqueue({
        reqId: i + 1,
        config: 1,
        index: i,
        track: 0,
        start: i,
        pieces: [0, Math.ceil(r.bytes / (256 * 1024))],
        ...(r.localBps === undefined ? {} : { localBps: r.localBps }),
        load: async () => ({ bytes: new Uint8Array(r.bytes), pieces: [] }),
      }),
    );
    for (let i = 0; i < 2_000 && sender.sentBytes < total; i++)
      await new Promise((r) => setImmediate(r));
    expect(sender.sentBytes).toBe(total);
    return now - 1_000;
  }
  const MiB = 1024 * 1024;
  const ms = (bytes: number, bps: number) => ((bytes * 8) / bps) * 1000;

  it("steady: paces each request at its own slot rate b_k (busy slots faster, quiet slots slower)", async () => {
    const elapsed = await elapsedFor(
      (s) => s.setMode("steady"),
      [
        { localBps: 80_000_000, bytes: 2 * MiB },
        { localBps: 10_000_000, bytes: 1 * MiB },
      ],
    );
    const ideal = ms(2 * MiB, 80e6) + ms(1 * MiB, 10e6);
    // 只差最後一幀的 15 ms 寬限與第一幀（不必等）。
    expect(elapsed).toBeGreaterThan(ideal - 40);
    expect(elapsed).toBeLessThanOrEqual(ideal);
  });

  it("fill: ignores b_k and uses the budget ceiling, never above 100 Mbps per channel", async () => {
    const fill = await elapsedFor(
      (s) => {
        s.capBps = 60_000_000;
        s.setMode("fill");
      },
      [{ localBps: 20_000_000, bytes: 4 * MiB }],
    );
    expect(fill).toBeGreaterThan(ms(4 * MiB, 60e6) - 40);
    expect(fill).toBeLessThan(ms(4 * MiB, 60e6) + 1);
    const channel = await elapsedFor(
      (s) => s.setMode("fill"),
      [{ localBps: 20_000_000, bytes: 2 * MiB }],
    );
    // 沒有預算上限：照單通道 100 Mbps（BUG-005 的 dcsctp 停頓教訓）。
    expect(channel).toBeGreaterThan(ms(2 * MiB, 100e6) - 40);
    // steady 也不超過預算上限。
    const capped = await elapsedFor(
      (s) => {
        s.capBps = 10_000_000;
        s.setMode("steady");
      },
      [{ localBps: 40_000_000, bytes: 1 * MiB }],
    );
    expect(capped).toBeGreaterThan(ms(1 * MiB, 10e6) - 40);
  });

  it("pause: finishes the started piece, starts nothing new, and resumes when the mode changes", async () => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    const sender = new DataSender(channel, 65_536, {
      now: () => 0,
      sleep: async () => {},
    });
    sender.setMode("pause");
    sender.enqueue({
      reqId: 1,
      config: 1,
      index: 0,
      track: 0,
      start: 0,
      pieces: [0, 2],
      localBps: 1_000_000,
      load: async () => ({ bytes: new Uint8Array(300 * 1024), pieces: [] }),
    });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(sender.sentBytes).toBe(0);
    sender.setMode("steady");
    for (let i = 0; i < 50 && sender.sentBytes < 300 * 1024; i++)
      await new Promise((r) => setImmediate(r));
    expect(sender.sentBytes).toBe(300 * 1024);
    expect(sender.paceMode).toBe("steady");
    expect(sender.rateFor({ localBps: 40_000_000 })).toBe(40_000_000);
    sender.setMode("fill");
    expect(sender.rateFor({ localBps: 40_000_000 })).toBe(100_000_000);
  });

  it("sends only the allowed urgent piece while paused", async () => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    const sender = new DataSender(channel, 65536, {
      now: () => 0,
      sleep: async () => {},
    });
    sender.setMode("pause");
    for (const index of [0, 1])
      sender.enqueue({
        reqId: index + 1,
        config: 1,
        index,
        track: 0,
        start: index,
        localBps: 20_000_000,
        pieces: [0, 1],
        load: async () => ({ bytes: new Uint8Array(64), pieces: [] }),
      });
    await new Promise((r) => setImmediate(r));
    expect(channel.sent).toHaveLength(0);
    sender.setPauseFilter((request) => request.index === 1);
    sender.wake();
    await new Promise((r) => setImmediate(r));
    expect(channel.sent).toHaveLength(1);
    expect(sender.has(1)).toBe(true);
    expect(sender.has(2)).toBe(false);
  });

  it("pause mid-load does not start the piece, and pause mid-piece finishes only that piece at localBps", async () => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    let now = 1_000;
    const wakeups: (() => void)[] = [];
    const sender = new DataSender(channel, 65_536, {
      now: () => now,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          wakeups.push(() => {
            now += ms;
            resolve();
          });
        }),
    });
    sender.capBps = 100_000_000;
    sender.setMode("steady");
    // 1. load() 尚未完成就切到 pause：載入回來不能開始送任何幀。
    let resolveLoad!: (seg: {
      bytes: Uint8Array<ArrayBuffer>;
      pieces: string[];
    }) => void;
    const loaded = new Promise<{
      bytes: Uint8Array<ArrayBuffer>;
      pieces: string[];
    }>((resolve) => (resolveLoad = resolve));
    sender.enqueue({
      reqId: 1,
      config: 1,
      index: 0,
      track: 0,
      start: 0,
      pieces: [0, 1],
      localBps: 20_000_000,
      load: () => loaded,
    });
    await new Promise((r) => setImmediate(r));
    sender.setMode("pause");
    resolveLoad({ bytes: new Uint8Array(64 * 1024), pieces: [] });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(channel.sent).toHaveLength(0);

    // 恢復 steady：送完 reqId 1；再排入兩塊的 reqId 2，第 0 塊送到一半時切 pause。
    sender.setMode("steady");
    for (let i = 0; i < 20 && sender.sentBytes < 64 * 1024; i++) {
      wakeups.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    expect(sender.sentBytes).toBe(64 * 1024);

    const beforeBytes = sender.sentBytes;
    const beforeFrames = channel.sent.length;
    sender.enqueue({
      reqId: 2,
      config: 1,
      index: 1,
      track: 0,
      start: 1,
      pieces: [0, 2],
      localBps: 20_000_000,
      load: async () => ({ bytes: new Uint8Array(512 * 1024), pieces: [] }),
    });
    // 跑到第 0 塊已送出至少 1 幀、接著進入 pace sleep。
    for (
      let i = 0;
      i < 20 && (channel.sent.length === beforeFrames || wakeups.length === 0);
      i++
    ) {
      if (channel.sent.length === beforeFrames) wakeups.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    expect(channel.sent.length).toBeGreaterThan(beforeFrames);
    sender.setMode("pause");
    // 收尾期間仍遵守 localBps，不跳到 capBps。
    expect(sender.rateFor({ localBps: 20_000_000 })).toBe(20_000_000);
    for (let i = 0; i < 30; i++) {
      wakeups.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    // 只送完已開始的第 0 塊（256 KiB），第 1 塊不開始。
    expect(sender.sentBytes - beforeBytes).toBe(256 * 1024);
  });
});
