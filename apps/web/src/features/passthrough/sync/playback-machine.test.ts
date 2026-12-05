import { describe, expect, it } from "vitest";
import {
  isAligned,
  PlaybackMachine,
  type PlaybackInput,
} from "./playback-machine";

function input(over: Partial<PlaybackInput> = {}): PlaybackInput {
  return {
    now: 10_000,
    hasEntryData: true,
    clockValid: true,
    hostPlaying: true,
    hostEnded: false,
    rate: 1,
    expected: 50,
    display: 50,
    paused: false,
    playbackRate: 1,
    end: 100,
    frame: 0.04,
    lastFrame: 99.96,
    hasBuffer: () => true,
    endReached: false,
    seekKey: "1:1:0",
    epochKey: "1:1",
    ...over,
  };
}

describe("PlaybackMachine (appendix C §2)", () => {
  it("1. notReady without entry data or a valid clock: pause and report buffering", () => {
    const m = new PlaybackMachine();
    expect(m.evaluate(input({ hasEntryData: false }))).toEqual({
      state: "notReady",
      commands: [{ type: "pause" }],
      report: "buffering",
      waitRange: null,
    });
    expect(m.evaluate(input({ clockValid: false, paused: true }))).toEqual({
      state: "notReady",
      commands: [],
      report: "buffering",
      waitRange: null,
    });
  });

  it("3. waits while its own seek is in flight, even when the host pauses", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 49 })); // starts a seek
    expect(
      m.evaluate(input({ now: 10_500, display: 49, hostPlaying: false })).state,
    ).toBe("seeking");
  });

  it("2. seek timeout counts a failure; two in a row report stuck", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 49 }));
    const first = m.evaluate(input({ now: 15_000, display: 49 }));
    expect(first.report).toBeNull();
    expect(first.state).toBe("seek"); // re-evaluated and seeks again
    const second = m.evaluate(input({ now: 20_000, display: 49 }));
    expect(second).toEqual({
      state: "seekTimeout",
      commands: [{ type: "pause" }],
      report: "stuck",
      waitRange: null,
    });
  });

  it("stays stuck (no further seeks) until the epoch changes", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 49 }));
    m.evaluate(input({ now: 15_000, display: 49 }));
    expect(m.evaluate(input({ now: 20_000, display: 49 })).report).toBe(
      "stuck",
    );
    expect(
      m.evaluate(input({ now: 20_100, display: 49, paused: true })),
    ).toEqual({
      state: "seekTimeout",
      commands: [],
      report: "stuck",
      waitRange: null,
    });
    expect(
      m.evaluate(
        input({ now: 20_200, display: 49, paused: true, epochKey: "1:2" }),
      ).state,
    ).toBe("seek");
  });

  it("does not carry an old epoch's seek timeout into a new epoch", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 49 })); // seek #1 (epoch 1:1)
    m.evaluate(input({ now: 15_000, display: 49 })); // timeout #1, seek #2 in epoch 1:1
    // 新 epoch：舊的第 2 次跳轉在新世代裡逾時，不應判 stuck。
    const d = m.evaluate(input({ now: 20_000, display: 49, epochKey: "1:2" }));
    expect(d.report).toBeNull();
    expect(d.state).toBe("seek");
  });

  it("measures seekLead from seeking→seeked and aims ahead by seekLead × R", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 40 }));
    expect(m.seeked(10_300, "1:1:0")).toBe(true);
    const d = m.evaluate(
      input({ now: 12_000, expected: 52, display: 40, rate: 1 }),
    );
    expect(d.commands).toContainEqual({ type: "seek", to: 52.35 });
  });

  it("reports that a seek started under an older seekKey does not count for alignment", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 40 }));
    expect(m.seeked(10_200, "1:1:1")).toBe(false);
  });

  it("4a. ended: waits for every track to be appended, then seeks to the last frame and pauses once", () => {
    const m = new PlaybackMachine();
    expect(m.evaluate(input({ hostEnded: true, endReached: false }))).toEqual({
      state: "ended",
      commands: [],
      report: null,
      waitRange: null,
    });
    const d = m.evaluate(
      input({ hostEnded: true, endReached: true, display: 90 }),
    );
    expect(d.commands).toEqual([
      { type: "pause" },
      { type: "seek", to: 99.96 },
    ]);
  });

  it("4. hostPaused: pause and jump only when the new target has enough buffer", () => {
    const m = new PlaybackMachine();
    expect(
      m.evaluate(input({ hostPlaying: false, display: 50.03 })).commands,
    ).toEqual([{ type: "pause" }]);
    expect(
      m.evaluate(input({ hostPlaying: false, display: 50.2, paused: true }))
        .commands,
    ).toEqual([{ type: "seek", to: 50 }]);
    const m2 = new PlaybackMachine();
    expect(
      m2.evaluate(
        input({
          hostPlaying: false,
          display: 50.2,
          paused: true,
          hasBuffer: () => false,
        }),
      ).waitRange,
    ).toEqual({ from: 50, to: 54 });
    expect(
      m2.evaluate(
        input({
          hostPlaying: false,
          display: 50.2,
          paused: true,
          hasBuffer: () => false,
        }),
      ).commands,
    ).toEqual([]);
  });

  it("5. waitData until the 4 s start buffer is there; while playing only 0.5 s; after a stall 4 s again", () => {
    const m = new PlaybackMachine();
    const upTo = (seconds: number) =>
      input({ hasBuffer: (_at, s) => s <= seconds });
    // 起播門檻 4 秒（使用者決定 2026-12-02）。
    expect(m.evaluate(upTo(3.9))).toEqual({
      state: "waitData",
      commands: [{ type: "pause" }],
      report: "buffering",
      waitRange: { from: 50, to: 54 },
    });
    expect(m.evaluate(upTo(4)).state).not.toBe("waitData");
    // 播放中只要 0.5 秒。
    expect(m.evaluate(upTo(0.5)).state).not.toBe("waitData");
    expect(m.evaluate(upTo(0.4)).waitRange).toEqual({ from: 50, to: 50.5 });
    // 缺資料暫停後要重新攢到 4 秒。
    expect(m.evaluate(upTo(1)).state).toBe("waitData");
    expect(m.evaluate(upTo(4)).state).not.toBe("waitData");
    // 換定位世代也要重新攢。
    expect(
      m.evaluate({ ...upTo(1), epochKey: "1:2", seekKey: "1:2:0" }).state,
    ).toBe("waitData");
  });

  it("gates a same-epoch host seek on the local start threshold", () => {
    const m = new PlaybackMachine();
    expect(m.evaluate(input()).state).toBe("play");
    const jumped = input({
      display: 45,
      seekId: 1,
      seekKey: "1:1:1",
      startBuffer: () => 1.9,
      hostPlaying: false,
      paused: true,
      hasBuffer: (_at, seconds) => seconds <= 1.8,
    });
    expect(m.evaluate(jumped).waitRange).toEqual({ from: 50, to: 51.9 });
    expect(
      m.evaluate({ ...jumped, hasBuffer: (_at, seconds) => seconds <= 1.9 })
        .commands,
    ).toEqual([{ type: "seek", to: 50 }]);
  });

  it("6. requires the 4 s start buffer at the seek target before an unprimed epoch seeks", () => {
    const m = new PlaybackMachine();
    // 先在舊 epoch 記錄 seekLead = 0.55 s。
    m.evaluate(input({ display: 40 }));
    m.seeked(10_500, "1:1:0");
    // 新 epoch 還沒開播：E = 50 有 4 秒（到 54.0），但 S = 50.55 往後只有 3.45 秒（不足 4 秒）。
    const d = m.evaluate(
      input({
        now: 12_000,
        expected: 50,
        display: 40,
        epochKey: "1:2",
        seekKey: "1:2:0",
        hasBuffer: (at, s) => at + s <= 54.0,
      }),
    );
    expect(d.state).toBe("waitData");
    expect(d.waitRange?.from).toBeCloseTo(50.55, 9);
    expect(d.waitRange?.to).toBeCloseTo(54.55, 9);
    // 緩衝補到 54.6 後才跳轉。
    const ready = m.evaluate(
      input({
        now: 12_100,
        expected: 50,
        display: 40,
        epochKey: "1:2",
        seekKey: "1:2:0",
        hasBuffer: (at, s) => at + s <= 54.6,
      }),
    );
    expect(ready.state).toBe("seek");
  });

  it("6. seeks when behind ≥ 300 ms or ahead ≥ 3 s, at most once per second", () => {
    const m = new PlaybackMachine();
    expect(m.evaluate(input({ display: 49.6 })).state).toBe("seek");
    m.seeked(10_100, "1:1:0");
    // within 1 s of the previous seek: falls through to play with rate adjustment
    expect(m.evaluate(input({ now: 10_500, display: 49.6 })).state).toBe(
      "play",
    );
    expect(m.evaluate(input({ now: 11_100, display: 49.6 })).state).toBe(
      "seek",
    );
    const ahead = new PlaybackMachine();
    expect(ahead.evaluate(input({ display: 53.01 })).state).toBe("seek");
    const small = new PlaybackMachine();
    expect(small.evaluate(input({ display: 49.8 })).state).toBe("play");
  });

  it("6. stays in waitData when the seek target itself is not buffered", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 40 }));
    m.seeked(10_900, "1:1:0"); // seekLead = 0.95
    const d = m.evaluate(
      input({ now: 12_000, display: 40, hasBuffer: (at) => at < 50.5 }),
    );
    expect(d).toMatchObject({ state: "waitData", report: "buffering" });
  });

  it("7. holds (pause) when 80 ms ≤ ahead < 3 s and schedules one wake per intent", () => {
    const m = new PlaybackMachine();
    m.setIntent("a");
    const d = m.evaluate(input({ display: 50.5 }));
    expect(d).toEqual({
      state: "hold",
      commands: [{ type: "pause" }, { type: "wake", at: 10_500 }],
      report: null,
      waitRange: null,
    });
    expect(
      m.evaluate(input({ now: 10_100, display: 50.5, paused: true })).commands,
    ).toEqual([]);
    m.setIntent("b"); // intent change invalidates the wake
    expect(
      m.evaluate(input({ now: 10_200, display: 50.5, paused: true })).commands,
    ).toEqual([{ type: "wake", at: 10_700 }]);
  });

  it("8. play resumes from pause and steers the rate (±5%, gain 0.5, dead zone 15 ms)", () => {
    const m = new PlaybackMachine();
    expect(
      m.evaluate(input({ paused: true, display: 50.01 })).commands,
    ).toEqual([{ type: "play" }]);
    const slower = m.evaluate(input({ display: 50.05 })).commands[0];
    expect(slower?.type === "rate" && slower.value).toBeCloseTo(0.975, 9);
    const faster = m.evaluate(input({ display: 49.8 })).commands[0];
    expect(faster?.type === "rate" && faster.value).toBeCloseTo(1.05, 9);
    expect(
      m.evaluate(input({ display: 50.04, rate: 2, playbackRate: 2 * 0.98 }))
        .commands,
    ).toEqual([]);
  });

  it("6. reports the seek landing range when S is not buffered so the planner can request it", () => {
    const m = new PlaybackMachine();
    m.evaluate(input({ display: 40 }));
    m.seeked(10_900, "1:1:0"); // seekLead = 0.95
    const d = m.evaluate(
      input({ now: 12_000, display: 40, hasBuffer: (at) => at < 50.5 }),
    );
    expect(d.waitRange?.from).toBeCloseTo(50.95, 9);
    expect(d.waitRange?.to).toBeCloseTo(51.45, 9);
  });

  it("clamps a seek 0.15 s before the end to the last valid frame and still plays from there", () => {
    const m = new PlaybackMachine();
    const d = m.evaluate(
      input({ expected: 99.85, display: 99, end: 100, lastFrame: 99.96 }),
    );
    expect(d.commands).toEqual([{ type: "seek", to: 99.85 }]);
    const late = new PlaybackMachine();
    late.seeked(0, "");
    const near = late.evaluate(
      input({ expected: 99.99, display: 99, lastFrame: 99.96 }),
    );
    expect(near.commands).toEqual([{ type: "seek", to: 99.96 }]);
  });

  it("4a. keeps waiting at the end while the last segment arrives late, without seeking", () => {
    const m = new PlaybackMachine();
    for (const now of [10_000, 11_000, 12_000]) {
      expect(
        m.evaluate(
          input({ now, hostEnded: true, endReached: false, display: 99.5 }),
        ).commands,
      ).toEqual([]);
    }
    expect(
      m.evaluate(
        input({
          now: 13_000,
          hostEnded: true,
          endReached: true,
          display: 99.5,
        }),
      ).commands,
    ).toEqual([{ type: "pause" }, { type: "seek", to: 99.96 }]);
  });

  it("isAligned requires a presented frame at or after the entry within 100 ms of E", () => {
    expect(isAligned(10.05, 10, 10.1)).toBe(true);
    expect(isAligned(9.99, 10, 10)).toBe(false);
    expect(isAligned(10.3, 10, 10.1)).toBe(false);
  });
});
