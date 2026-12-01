import { expect, it } from "vitest";
import { STALL, SwarmStall } from "./host-stall";

// 附錄 D §4「卡住」：只採計可驗證的進度證據，停派 60 秒。
const valid = (id: number) => id === 1;

it("pauses a source whose pending bytes have not moved for 3 seconds", () => {
  const stall = new SwarmStall();
  const report = (sentBytes: number, pendingBytes: number, at: number) =>
    stall.status("s", [{ grantId: 1, sentBytes, pendingBytes }], valid, at);
  expect(report(0, 1000, 0)).toBe(false);
  expect(report(500, 1000, 2000)).toBe(false); // 有前進
  expect(report(500, 1000, 4000)).toBe(false); // 才 2 秒
  expect(report(500, 1000, 5000)).toBe(true); // 3 秒沒前進
  expect(stall.allowed("s", 5000 + STALL.pauseMs - 1)).toBe(false);
  expect(stall.allowed("s", 5000 + STALL.pauseMs)).toBe(true);
});

it("ignores grants with nothing pending and grants that are not live", () => {
  const stall = new SwarmStall();
  // 沒有待送（例如接收者還沒送 req、還在等上游）不算卡住。
  stall.status("s", [{ grantId: 1, sentBytes: 0, pendingBytes: 0 }], valid, 0);
  expect(
    stall.status(
      "s",
      [{ grantId: 1, sentBytes: 0, pendingBytes: 0 }],
      valid,
      9000,
    ),
  ).toBe(false);
  // 不是房主發給他的有效指派：不採計。
  stall.status("s", [{ grantId: 2, sentBytes: 0, pendingBytes: 9 }], valid, 0);
  expect(
    stall.status(
      "s",
      [{ grantId: 2, sentBytes: 0, pendingBytes: 9 }],
      valid,
      9000,
    ),
  ).toBe(false);
  expect(stall.allowed("s", 9000)).toBe(true);
});

it("pauses after timeouts from two different receivers within 60 seconds", () => {
  const stall = new SwarmStall();
  expect(stall.timeout("s", "a", 0)).toBe(false);
  expect(stall.timeout("s", "a", 1000)).toBe(false); // 同一位接收者不算兩位
  expect(stall.timeout("s", "b", STALL.timeoutWindowMs + 500)).toBe(true);
  expect(stall.allowed("s", STALL.timeoutWindowMs + 600)).toBe(false);

  const late = new SwarmStall();
  late.timeout("s", "a", 0);
  expect(late.timeout("s", "b", STALL.timeoutWindowMs + 1)).toBe(false); // 超過 60 秒
});
