import { expect, it, vi } from "vitest";
import type { TransportError } from "../common";
import { flush, makeViewer, sdp, useRtcFakes } from "./test-fixtures";
import { ICE_CONNECT_TIMEOUT_MS } from "./viewer";

// BUG-007（streaming.md §3「收看者連線逾時、失敗原因與自動重試」）：
// 收看端送出 answer 後 ICE 連不通，不可無限停在 connecting，要回報帶原因的 PEER_FAILED。

useRtcFakes();

const STUN = [{ urls: "stun:stun.cloudflare.com:3478" }];
const TURN = [
  ...STUN,
  { urls: ["turn:turn.example:3478"], username: "u", credential: "c" },
];

async function answered(iceServers: RTCIceServer[]) {
  const v = makeViewer();
  v.fetchIceServers.mockResolvedValue(iceServers);
  const states = vi.fn();
  const errors = vi.fn<(error: TransportError) => void>();
  v.viewer.onState(states);
  v.viewer.onError(errors);
  await v.viewer.start();
  v.signal.deliver("host", { type: "offer", negotiationId: "A", sdp: sdp() });
  await flush();
  expect(v.signal.description("answer").negotiationId).toBe("A");
  return { ...v, states, errors, pc: v.connections[0]! };
}

it("沒有 TURN：answer 後 15 秒仍未連通就關閉連線，回報 no_direct_connection", async () => {
  const v = await answered(STUN);
  v.pc.setIceConnectionState("checking");
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS - 1);
  expect(v.errors).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(v.errors).toHaveBeenCalledTimes(1);
  const error = v.errors.mock.calls[0]![0];
  expect(error).toMatchObject({
    code: "PEER_FAILED",
    reason: "no_direct_connection",
  });
  expect(error.message).toContain("房主電腦開的熱點");
  expect(error.message).not.toMatch(/TURN/i);
  expect(v.pc.closed).toBe(true);
  expect(v.states).toHaveBeenLastCalledWith("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("有 TURN：逾時回報 ice_failed", async () => {
  const v = await answered(TURN);
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS);
  expect(v.errors.mock.calls[0]![0]).toMatchObject({
    code: "PEER_FAILED",
    reason: "ice_failed",
  });
});

it("連通就取消計時；斷線後重新計時，房主的 ICE restart 會換新的期限", async () => {
  const v = await answered(STUN);
  v.pc.setIceConnectionState("connected");
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS * 2);
  expect(v.errors).not.toHaveBeenCalled();
  v.pc.setIceConnectionState("disconnected");
  await vi.advanceTimersByTimeAsync(10_000);
  // 房主在斷線 5 秒後 restart（同一個 SDP session，版本加一）。
  const restarted = sdp("100", "restarted").replace("100 1 IN", "100 2 IN");
  v.signal.deliver("host", {
    type: "offer",
    negotiationId: "B",
    sdp: restarted,
  });
  await flush();
  expect(v.signal.description("answer").negotiationId).toBe("B");
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS - 1);
  expect(v.errors).not.toHaveBeenCalled();
  v.pc.setIceConnectionState("connected");
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS);
  expect(v.errors).not.toHaveBeenCalled();
  expect(v.states).toHaveBeenLastCalledWith("playing");
  expect(v.connections).toHaveLength(1);
});

it("ICE failed：立刻回報原因一次但保留連線，房主 restart 後可回到 playing", async () => {
  const v = await answered(STUN);
  v.pc.setIceConnectionState("checking");
  v.pc.setIceConnectionState("failed");
  v.pc.setConnectionState("failed");
  expect(v.errors).toHaveBeenCalledTimes(1);
  expect(v.errors.mock.calls[0]![0]).toMatchObject({
    code: "PEER_FAILED",
    reason: "no_direct_connection",
  });
  expect(v.states).toHaveBeenLastCalledWith("failed");
  expect(v.pc.closed).toBe(false);
  // 失敗後不再另外逾時回報。
  await vi.advanceTimersByTimeAsync(ICE_CONNECT_TIMEOUT_MS * 2);
  expect(v.errors).toHaveBeenCalledTimes(1);
  const restarted = sdp("100", "restarted").replace("100 1 IN", "100 2 IN");
  v.signal.deliver("host", {
    type: "offer",
    negotiationId: "B",
    sdp: restarted,
  });
  await flush();
  v.pc.setConnectionState("connecting");
  v.pc.setIceConnectionState("checking");
  expect(v.states).toHaveBeenLastCalledWith("connecting");
  v.pc.setIceConnectionState("connected");
  v.pc.setConnectionState("connected");
  expect(v.states).toHaveBeenLastCalledWith("playing");
  expect(v.errors).toHaveBeenCalledTimes(1);
});
