import { describe, expect, test } from "vitest";
import { playerStatus, type PlayerStatusInput } from "./player-status";

const base: PlayerStatusInput = {
  live: true,
  state: "connecting",
  errorMessage: null,
  hostName: "小明",
  hostOnline: true,
};

describe("playerStatus", () => {
  test("未開播：等待房主；房主離線時說明", () => {
    expect(playerStatus({ ...base, live: false }).text).toBe(
      "等待 小明 開始播放…",
    );
    expect(playerStatus({ ...base, live: false, hostOnline: false }).text).toBe(
      "房主目前離線，等待房主回來…",
    );
    expect(
      playerStatus({
        ...base,
        live: false,
        hostOnline: false,
        hostPresent: false,
      }),
    ).toEqual({
      text: "房主已離開房間。",
      tone: "info",
      reconnect: false,
    });
  });

  test.each([
    ["waiting", "連線中…"],
    ["connecting", "連線中…"],
    ["buffering", "緩衝中…"],
    ["playing", null],
  ] as const)("直播中 %s → %s", (state, text) => {
    expect(playerStatus({ ...base, state })).toMatchObject({
      text,
      reconnect: false,
    });
  });

  test("失敗：顯示原因與重新連線按鈕", () => {
    expect(
      playerStatus({ ...base, state: "failed", errorMessage: "等不到房主" }),
    ).toEqual({ text: "等不到房主", tone: "error", reconnect: true });
    expect(playerStatus({ ...base, state: "failed" }).text).toBe("連線失敗。");
  });

  test("BUG-007：自動重試時顯示原因、進度與重新連線按鈕", () => {
    const retry = { attempt: 1, max: 3, errorMessage: "無法和房主直接連線。" };
    expect(
      playerStatus({
        ...base,
        state: "failed",
        errorMessage: "無法和房主直接連線。",
        retry: { ...retry, phase: "waiting" },
      }),
    ).toEqual({
      text: "無法和房主直接連線。\n稍後自動重試（第 1／3 次）…",
      tone: "error",
      reconnect: true,
    });
    expect(
      playerStatus({
        ...base,
        state: "connecting",
        retry: { ...retry, phase: "connecting" },
      }),
    ).toEqual({
      text: "無法和房主直接連線。\n正在自動重試（第 1／3 次）…",
      tone: "info",
      reconnect: true,
    });
    expect(
      playerStatus({
        ...base,
        state: "failed",
        errorMessage: "無法和房主直接連線。",
        retry: { ...retry, attempt: 3, phase: "exhausted" },
      }).text,
    ).toBe(
      "無法和房主直接連線。\n已自動重試 3 次，請確認網路後按「重新連線」。",
    );
    // 次數用完後再連線中（例如房主重新開播）不再顯示重試進度。
    expect(
      playerStatus({
        ...base,
        retry: { ...retry, attempt: 3, phase: "exhausted" },
      }),
    ).toMatchObject({ text: "連線中…", reconnect: false });
  });
});
