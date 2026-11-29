import { describe, expect, it } from "vitest";
import { ClockSync } from "./clock";
import {
  DisplayClock,
  expectedTime,
  type HostState,
  type VideoSnapshot,
} from "./display-time";

describe("ClockSync (appendix C §1)", () => {
  it("uses the minimum-RTT sample within 60 s, keeps at most 16, and resets", () => {
    const c = new ClockSync();
    c.add(0, 1_000_050, 100); // rtt 100, offset 1_000_000
    c.add(1_000, 1_001_010, 1_020); // rtt 20, offset 1_000_000
    expect(c.estimate(2_000)).toEqual({
      rtt: 20,
      offset: 1_000_000,
      at: 1_020,
    });
    expect(c.estimate(61_021)).toBeNull();
    for (let i = 0; i < 20; i++) c.add(100_000 + i, 0, 100_000 + i + 50);
    expect(c.estimate(100_100)!.rtt).toBe(50);
    c.reset();
    expect(c.estimate(100_100)).toBeNull();
  });

  it("probes 8 times at 50 ms after a reset, then every 2 s", () => {
    const c = new ClockSync();
    const delays = Array.from({ length: 10 }, () => c.nextPingDelay());
    expect(delays).toEqual([50, 50, 50, 50, 50, 50, 50, 50, 2000, 2000]);
    c.reset();
    expect(c.nextPingDelay()).toBe(50);
  });
});

describe("DisplayClock and expectedTime", () => {
  const playing: VideoSnapshot = {
    now: 1_100,
    currentTime: 9.9,
    paused: false,
    seeking: false,
    waiting: false,
    playbackRate: 1,
  };

  it("extrapolates from a fresh frame anchor and falls back to currentTime otherwise", () => {
    const d = new DisplayClock();
    expect(d.displayTime(playing)).toBe(9.9);
    d.onFrame(1_000, 10);
    expect(d.displayTime(playing)).toBeCloseTo(10.1, 9);
    expect(d.displayTime({ ...playing, now: 1_300 })).toBe(9.9); // anchor older than 250 ms
    expect(d.displayTime({ ...playing, paused: true })).toBe(9.9);
    d.invalidate();
    expect(d.displayTime(playing)).toBe(9.9);
  });

  it("E advances with the host clock only while playing", () => {
    const state: HostState = {
      config: 1,
      seekId: 0,
      playing: true,
      ended: false,
      mediaTime: 10,
      hostClock: 5_000,
      rate: 1,
      seekTarget: 0,
      waitId: null,
      waitingFor: [],
    };
    expect(expectedTime(state, 4_000, 2_000)).toBeCloseTo(11, 9);
    expect(expectedTime({ ...state, rate: 2 }, 4_000, 2_000)).toBeCloseTo(
      12,
      9,
    );
    expect(expectedTime({ ...state, playing: false }, 9_000, 2_000)).toBe(10);
  });
});
