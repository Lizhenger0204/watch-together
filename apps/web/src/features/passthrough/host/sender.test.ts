import { expect, it } from "vitest";
import { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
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
