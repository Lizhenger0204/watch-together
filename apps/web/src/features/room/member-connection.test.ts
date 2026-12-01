import { describe, expect, test } from "vitest";
import { connectionLabel } from "./member-connection";

// BUG-007：房主成員列表顯示每位收看者的連線狀態、原因與重試進度。
describe("connectionLabel", () => {
  test.each([
    [{ state: "connecting" }, "連線中"],
    [{ state: "playing" }, "觀看中"],
    [{ state: "failed" }, "連線失敗"],
    [
      { state: "failed", reason: "no_direct_connection", retry: 1 },
      "無法直連・即將重試（第 1 次）",
    ],
    [
      { state: "connecting", reason: "no_direct_connection", retry: 2 },
      "重試中（第 2 次）・上次無法直連",
    ],
    [
      { state: "failed", reason: "no_direct_connection" },
      "無法直連・已停止自動重試",
    ],
    [
      { state: "failed", reason: "no_offer", retry: 1 },
      "收不到房主的連線・即將重試（第 1 次）",
    ],
    [{ state: "failed", reason: "ice_failed" }, "影音連線失敗・已停止自動重試"],
    [{ state: "failed", retry: 1 }, "連線失敗・即將重試（第 1 次）"],
    [{ state: "connecting", retry: 1 }, "重試中（第 1 次）"],
  ] as const)("%o → %s", (status, label) => {
    expect(connectionLabel(status)).toBe(label);
  });
});
