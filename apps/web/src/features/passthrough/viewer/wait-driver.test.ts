import { expect, it } from "vitest";
import type { StateMessage } from "../protocol/messages";
import type { SyncDriver } from "./sync-driver";
import { WaitDriver } from "./wait-driver";

it("waits for all tail segments and idle append queues even when buffered ranges cover the tail", () => {
  const state: StateMessage = {
    type: "state",
    config: 1,
    seekId: 3,
    playing: false,
    ended: false,
    mediaTime: 98.5,
    hostClock: 0,
    rate: 1,
    seekTarget: 0,
    waitId: 17,
    waitingFor: ["viewer"],
  };
  let now = 100;
  const wait = new WaitDriver(
    () => state,
    () => "viewer",
    () => now,
  );
  const gap = { canAppendBefore: () => false };
  const empty = { covers: () => false };
  expect(wait.needsEpoch(gap, empty)).toBe(true);
  expect(wait.needsEpoch(gap, empty)).toBe(false);
  expect(wait.urgent(100, 90)).toEqual({ from: 90, to: 100 });
  const sync: Pick<SyncDriver, "onFrame" | "onSeeked" | "seekTo"> = {
    onFrame: null,
    onSeeked: null,
    seekTo: () => {},
  };
  wait.attach(sync, () => null);
  const receiver = { epoch: 1, reachedEnd: false };
  const sink = { covers: () => true, appendIdle: false };
  const input = { config: 1, receiver, sink, end: 100, clockValid: true, sync };
  wait.evaluate(input);
  now = 120;
  sync.onFrame?.(98.51, now);
  wait.evaluate(input);
  expect(wait.readyWaitId).toBeNull();
  receiver.reachedEnd = true;
  wait.evaluate(input);
  expect(wait.readyWaitId).toBeNull();
  sink.appendIdle = true;
  wait.evaluate(input);
  expect(wait.readyWaitId).toBe(17);
});
