import { describe, expect, it } from "vitest";
import { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { DataSender } from "./sender";
import { SendMeter } from "./send-meter";

describe("SendMeter：第一、二層實際上傳量（quality-levels.md §4）", () => {
  it("累計交給頻道的位元組，取最近 3 秒平均；停送後 3 秒內降到 0", () => {
    const meter = new SendMeter();
    expect(meter.sample(0)).toBeNull();
    meter.count(250_000);
    meter.count(125_000);
    // 1 秒送了 375 kB ⇒ 3 Mbps。
    expect(meter.sample(1000)).toBe(3_000_000);
    meter.count(250_000);
    expect(meter.sample(2000)).toBe(2_500_000);
    // 暫停：不再累加。
    expect(meter.sample(3000)).toBeGreaterThan(0);
    expect(meter.sample(4000)).toBeGreaterThan(0);
    expect(meter.sample(5000)).toBe(0);
  });

  it("停表（沒有連線）後重新起算，停表期間的計數不算進下一段", () => {
    const meter = new SendMeter();
    meter.sample(0);
    meter.count(125_000);
    meter.reset();
    meter.count(999_999);
    expect(meter.sample(5000)).toBeNull();
    meter.count(125_000);
    expect(meter.sample(6000)).toBe(1_000_000);
  });

  it("計時器啟動時就建立基準：第一次取樣前送完的位元組算進第一個時間窗（第四輪複審）", () => {
    const meter = new SendMeter();
    meter.count(999_999); // 停表期間的計數不算
    meter.start(0);
    meter.count(26_669);
    // 第一個 tick 就有數字，不是只當起點回傳 null（否則這 26,669 B 永遠不會顯示）。
    expect(meter.sample(1000)).toBe(26_669 * 8);
    expect(meter.sample(4000)).toBe(0);
  });

  it("小塊送到一半頻道就關閉：已交給頻道的幀照樣計入，不重複計算（第三輪複審）", async () => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    const sleeps: (() => void)[] = [];
    const meter = new SendMeter();
    const sender = new DataSender(
      channel,
      65536,
      {
        now: () => 0,
        sleep: () => new Promise<void>((resolve) => sleeps.push(resolve)),
      },
      undefined,
      undefined,
      (bytes) => meter.count(bytes),
    );
    sender.capBps = 40e6;
    meter.sample(0);
    sender.enqueue({
      reqId: 1,
      config: 1,
      index: 0,
      track: 0,
      start: 0,
      pieces: [0, 1],
      load: async () => ({ bytes: new Uint8Array(256 * 1024), pieces: [] }),
    });
    for (let i = 0; i < 20 && !sleeps.length; i++)
      await new Promise((r) => setImmediate(r));
    const handed = channel.sent.reduce(
      (sum, frame) => sum + (typeof frame === "string" ? 0 : frame.byteLength),
      0,
    );
    expect(handed).toBeGreaterThan(0);
    expect(handed).toBeLessThan(256 * 1024);
    // 整塊還沒送完，sentBytes 仍是 0；實際上傳照交給頻道的量算。
    expect(sender.sentBytes).toBe(0);
    sender.stop();
    channel.close();
    sleeps.forEach((resolve) => resolve());
    expect(meter.sample(1000)).toBe(handed * 8);
  });
});
