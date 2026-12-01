import { expect, it } from "vitest";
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
  sender.rateBps = 240_000_000;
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

it.each(["cancel", "gate-toggle"] as const)(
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
    sender.rateBps = 40_000_000;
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
      if (res.type === "piece") {
        assembled.push({
          reqId: res.header.reqId,
          piece: res.header.piece,
          byte: res.data[0]!,
        });
      }
    }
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
  sender.rateBps = 40_000_000;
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
  sender.rateBps = 160_000;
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
