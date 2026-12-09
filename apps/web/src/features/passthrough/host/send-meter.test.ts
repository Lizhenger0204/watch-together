import { describe, expect, it } from "vitest";
import { SendMeter } from "./send-meter";

describe("SendMeter：第一、二層實際上傳量（T-151 審查 P2）", () => {
  it("加總各送出器的增量，取最近 3 秒平均；停送後 3 秒內降到 0", () => {
    const meter = new SendMeter();
    const a = { sentBytes: 0 };
    const b = { sentBytes: 0 };
    expect(meter.sample(0, [a, b])).toBeNull();
    a.sentBytes += 250_000;
    b.sentBytes += 125_000;
    // 1 秒送了 375 kB ⇒ 3 Mbps。
    expect(meter.sample(1000, [a, b])).toBe(3_000_000);
    a.sentBytes += 250_000;
    expect(meter.sample(2000, [a, b])).toBe(2_500_000);
    // 暫停：送出器不再前進。
    expect(meter.sample(3000, [a, b])).toBeGreaterThan(0);
    expect(meter.sample(4000, [a, b])).toBeGreaterThan(0);
    expect(meter.sample(5000, [a, b])).toBe(0);
  });

  it("關閉的送出器（這次不在清單）照樣結算關閉前送出的最後一段", () => {
    const meter = new SendMeter();
    const a = { sentBytes: 0 };
    meter.sample(0, [a]);
    a.sentBytes += 125_000; // 關閉前又送了 125 kB，接著頻道關閉、不在清單
    expect(meter.sample(1000, [])).toBe(1_000_000);
    a.sentBytes += 125_000; // 已移出追蹤，不再計入
    expect(meter.sample(2000, [])).toBe(500_000);
  });

  it("換了送出器（新 config）從 0 起算；沒有送出器時為 0", () => {
    const meter = new SendMeter();
    const old = { sentBytes: 9_000_000 };
    meter.sample(0, [old]);
    const next = { sentBytes: 125_000 };
    expect(meter.sample(1000, [next, null])).toBe(1_000_000);
    expect(meter.sample(2000, [])).toBe(500_000);
  });
});
