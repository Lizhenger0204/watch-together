import { expect, it } from "vitest";
import type { HostState } from "../sync/display-time";
import { canResumeStreaming } from "./streaming-position";

it("restarts when the host has jumped beyond the buffer after MMS stopped requesting", () => {
  const state: HostState = {
    config: 1,
    seekId: 2,
    playing: true,
    ended: false,
    mediaTime: 22,
    hostClock: 5_000,
    rate: 1,
    seekTarget: 22,
    waitId: null,
    waitingFor: [],
  };
  const sink = { covers: (from: number, to: number) => from >= 0 && to < 18 };
  expect(canResumeStreaming(sink, state, 5_100, 0)).toBe(false);
  expect(canResumeStreaming(sink, { ...state, mediaTime: 17 }, 5_100, 0)).toBe(
    true,
  );
  expect(canResumeStreaming(sink, state, 5_100, undefined)).toBe(false);
});
