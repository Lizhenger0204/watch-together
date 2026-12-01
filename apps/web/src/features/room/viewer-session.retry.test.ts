import type { ClientMessageOf } from "@project/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TransportError } from "../transport";
import { AUTO_RETRY_DELAYS_MS, ViewerRetry } from "./viewer-retry";
import { FIRST_OFFER_TIMEOUT_MS } from "./viewer-session";
import {
  live,
  modeUpdate,
  offer,
  setup,
  signal,
  snapshot,
} from "./viewer-session.fixtures";

// BUG-007（streaming.md §3「收看者連線逾時、失敗原因與自動重試」）。

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const noDirect = () =>
  new TransportError("PEER_FAILED", "無法和房主直接連線。", {
    reason: "no_direct_connection",
  });

function lastStatus(s: ReturnType<typeof setup>) {
  const statuses = s.sent.filter(
    (m): m is ClientMessageOf<"member:status"> => m.type === "member:status",
  );
  return statuses[statuses.length - 1];
}

/** 進房、開播中、已收到 offer 的 P2P 收看者。 */
async function connecting(retry?: ViewerRetry) {
  const s = setup({ retry });
  s.receive(snapshot({ live: true }));
  await s.last().ready();
  s.receive(signal(offer("n1")));
  return s;
}

describe("P2P 連線失敗後自動重試", () => {
  test("傳輸回報失敗：顯示原因、回報 reason 與 retry，時間到才換新的 WebSocket", async () => {
    const s = await connecting();
    s.last().events.emit("state", "failed");
    s.last().events.emit("error", noDirect());
    expect(s.session.getView()).toMatchObject({
      state: "failed",
      error: { reason: "no_direct_connection" },
      retry: { attempt: 1, max: 3, phase: "waiting" },
    });
    expect(lastStatus(s)).toEqual({
      type: "member:status",
      state: "failed",
      reason: "no_direct_connection",
      retry: 1,
    });
    vi.advanceTimersByTime(AUTO_RETRY_DELAYS_MS[0] - 1);
    expect(s.requestNewSocket).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(s.requestNewSocket).toHaveBeenCalledTimes(1);
    expect(s.last().destroyed).toBe(true);
  });

  test("次數跨 WebSocket 保留：重試中回報 connecting＋retry，3 次後停在失敗等手動", async () => {
    const retry = new ViewerRetry();
    let s = await connecting(retry);
    s.last().events.emit("error", noDirect());
    for (const [index, delay] of AUTO_RETRY_DELAYS_MS.entries()) {
      const attempt = index + 1;
      vi.advanceTimersByTime(delay);
      expect(s.requestNewSocket).toHaveBeenCalledTimes(1);
      // use-room 換新的 WebSocket，建立新的 session（共用同一個 ViewerRetry）。
      s = await connecting(retry);
      expect(s.session.getView()).toMatchObject({
        state: "connecting",
        error: null,
        retry: {
          attempt,
          phase: "connecting",
          error: { message: "無法和房主直接連線。" },
        },
      });
      expect(lastStatus(s)).toMatchObject({
        state: "connecting",
        reason: "no_direct_connection",
        retry: attempt,
      });
      s.last().events.emit("state", "failed");
      s.last().events.emit("error", noDirect());
    }
    expect(s.session.getView()).toMatchObject({
      retry: { attempt: 3, phase: "exhausted" },
    });
    expect(lastStatus(s)).toEqual({
      type: "member:status",
      state: "failed",
      reason: "no_direct_connection",
    });
    vi.advanceTimersByTime(60_000);
    expect(s.requestNewSocket).not.toHaveBeenCalled();
    // 手動重新連線：立即重試並歸零。
    s.session.reconnect();
    expect(s.requestNewSocket).toHaveBeenCalledTimes(1);
    expect(retry.view(false)).toBeNull();
  });

  test("等待重試期間房主 ICE restart 救回：取消重試、次數歸零", async () => {
    const retry = new ViewerRetry();
    const s = await connecting(retry);
    s.last().events.emit("state", "failed");
    s.last().events.emit("error", noDirect());
    s.last().events.emit("state", "playing");
    expect(s.session.getView()).toMatchObject({
      state: "playing",
      error: null,
      retry: null,
    });
    expect(lastStatus(s)).toEqual({ type: "member:status", state: "playing" });
    vi.advanceTimersByTime(60_000);
    expect(s.requestNewSocket).not.toHaveBeenCalled();
    expect(retry.view(false)).toBeNull();
  });

  test("等不到首份 offer：原因為 no_offer，同樣自動重試", async () => {
    const s = setup();
    s.receive(snapshot({ live: true }));
    await s.last().ready();
    vi.advanceTimersByTime(FIRST_OFFER_TIMEOUT_MS);
    expect(s.session.getView()).toMatchObject({
      state: "failed",
      error: { reason: "no_offer" },
      retry: { attempt: 1, phase: "waiting" },
    });
    expect(lastStatus(s)).toMatchObject({ reason: "no_offer", retry: 1 });
    vi.advanceTimersByTime(AUTO_RETRY_DELAYS_MS[0]);
    expect(s.requestNewSocket).toHaveBeenCalledTimes(1);
  });

  test("停播或切到轉發：取消等待中的重試並歸零", async () => {
    for (const stop of [live(false), modeUpdate("relay")]) {
      const retry = new ViewerRetry();
      const s = await connecting(retry);
      s.last().events.emit("error", noDirect());
      s.receive(stop);
      vi.advanceTimersByTime(60_000);
      expect(s.requestNewSocket).not.toHaveBeenCalled();
      expect(retry.view(false)).toBeNull();
      expect(s.session.getView().retry).toBeNull();
    }
  });

  test("轉發模式不自動重試", async () => {
    const s = setup();
    s.receive(snapshot({ live: true, mode: "relay" }));
    await s.last().ready();
    s.last().events.emit(
      "error",
      new TransportError("RELAY_FAILED", "轉發連線失敗"),
    );
    expect(s.session.getView()).toMatchObject({ retry: null });
    vi.advanceTimersByTime(60_000);
    expect(s.requestNewSocket).not.toHaveBeenCalled();
    expect(s.transports).toHaveLength(1);
  });
});
