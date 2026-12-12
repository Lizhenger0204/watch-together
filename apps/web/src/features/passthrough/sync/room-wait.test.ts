import { describe, expect, it } from "vitest";
import {
  RoomWaitController,
  type WaitContext,
  type WaitStatus,
} from "./room-wait";

const ctx: WaitContext = {
  hostPlaying: true,
  ended: false,
  seekId: 0,
  participant: true,
};
const lag = (
  lagMs: number | null,
  over: Partial<WaitStatus> = {},
): WaitStatus => ({ epoch: 1, seekId: 0, lagMs, readyWaitId: null, ...over });

function started(w: RoomWaitController, id = "a", now = 0) {
  w.status(now, id, lag(5001), ctx);
  return w.status(now + 250, id, lag(5100), ctx);
}

describe("RoomWaitController (appendix I)", () => {
  it("triggers only after two consecutive status reports above 5000 ms", () => {
    const w = new RoomWaitController();
    expect(w.status(0, "a", lag(5000), ctx)).toEqual([]);
    expect(w.status(250, "a", lag(5001), ctx)).toEqual([]);
    expect(w.status(500, "a", lag(4000), ctx)).toEqual([]);
    expect(w.status(750, "a", lag(5001), ctx)).toEqual([]);
    expect(w.status(1000, "a", lag(5002), ctx)).toEqual([
      { type: "startWait", waitId: 1, waitingFor: ["a"] },
    ]);
  });

  it("ignores non-participants, a paused or ended host, stale seekId and null lag", () => {
    const w = new RoomWaitController();
    for (const c of [
      { ...ctx, participant: false },
      { ...ctx, hostPlaying: false },
      { ...ctx, ended: true },
    ]) {
      w.status(0, "a", lag(6000), c);
      expect(w.status(250, "a", lag(6000), c)).toEqual([]);
    }
    const s = new RoomWaitController();
    s.status(0, "a", lag(6000), ctx);
    expect(s.status(250, "a", lag(6000, { seekId: 9 }), ctx)).toEqual([]);
    expect(s.status(500, "a", lag(6000), ctx)).toEqual([]); // count was cleared
    const n = new RoomWaitController();
    n.status(0, "a", lag(6000), ctx);
    n.status(250, "a", lag(null), ctx);
    expect(n.status(500, "a", lag(6000), ctx)).toEqual([]);
  });

  it("clears the consecutive count when the epoch changes", () => {
    const w = new RoomWaitController();
    w.status(0, "a", lag(6000), ctx);
    expect(w.status(250, "a", lag(6000, { epoch: 2 }), ctx)).toEqual([]);
  });

  it("adds a second member during the wait (host already paused) only once and does not reset the deadline; timeouts only remove (T-154)", () => {
    const w = new RoomWaitController();
    started(w);
    const paused = { ...ctx, hostPlaying: false };
    w.status(1000, "b", lag(7000), paused);
    expect(w.status(1250, "b", lag(7000), paused)).toEqual([
      { type: "updateWait", waitId: 1, waitingFor: ["a", "b"] },
    ]);
    expect(w.status(1500, "b", lag(7000), paused)).toEqual([]);
    expect(w.tick(15_249)).toEqual([]);
    expect(w.tick(15_250)).toEqual([
      { type: "updateWait", waitId: 1, waitingFor: ["b"] },
    ]);
    expect(w.tick(16_250)).toEqual([{ type: "resume", waitId: 1 }]);
  });

  it("resumes only when every listed member reports ready for the current waitId", () => {
    const w = new RoomWaitController();
    started(w);
    const paused = { ...ctx, hostPlaying: false };
    w.status(1000, "b", lag(7000), paused);
    w.status(1250, "b", lag(7000), paused);
    expect(w.status(2000, "a", lag(9000, { readyWaitId: 0 }), paused)).toEqual(
      [],
    ); // stale waitId
    expect(w.status(2000, "a", lag(9000, { readyWaitId: 1 }), paused)).toEqual(
      [],
    );
    expect(w.status(2100, "b", lag(9000, { readyWaitId: 1 }), paused)).toEqual([
      { type: "resume", waitId: 1 },
    ]);
    expect(w.waiting).toBeNull();
  });

  it("keeps a member listed across a new epoch (stuck/quota) but drops its old readiness", () => {
    const w = new RoomWaitController();
    const paused = { ...ctx, hostPlaying: false };
    started(w);
    w.newEpoch("a", 2);
    expect(w.waiting).toEqual({ waitId: 1, waitingFor: ["a"] });
    expect(w.status(1100, "a", lag(9000, { readyWaitId: 1 }), paused)).toEqual(
      [],
    );
    expect(
      w.status(1200, "a", lag(9000, { epoch: 2, readyWaitId: 1 }), paused),
    ).toEqual([{ type: "resume", waitId: 1 }]);
  });

  it("A ready, B not; A opens a new epoch (quota): B getting ready does not resume on A's stale readiness", () => {
    const w = new RoomWaitController();
    const paused = { ...ctx, hostPlaying: false };
    started(w, "a");
    w.status(300, "b", lag(7000), paused);
    w.status(550, "b", lag(7000), paused);
    expect(w.status(1000, "a", lag(9000, { readyWaitId: 1 }), paused)).toEqual(
      [],
    );
    w.newEpoch("a", 2);
    expect(w.status(1200, "b", lag(9000, { readyWaitId: 1 }), paused)).toEqual(
      [],
    );
    // A 的期限沿用：從 250 ms 加入起 15 秒。
    expect(w.tick(15_250)).toEqual([
      { type: "updateWait", waitId: 1, waitingFor: ["b"] },
      { type: "resume", waitId: 1 },
    ]);
  });

  it("resumes if the only unready viewer returns to the start-watching screen", () => {
    const w = new RoomWaitController();
    const paused = { ...ctx, hostPlaying: false };
    started(w, "a");
    w.status(300, "b", lag(7000), paused);
    w.status(550, "b", lag(7000), paused);
    w.status(1000, "a", lag(0, { readyWaitId: 1 }), paused);
    expect(
      w.status(1100, "b", lag(null), { ...paused, participant: false }),
    ).toEqual([
      { type: "updateWait", waitId: 1, waitingFor: ["a"] },
      { type: "resume", waitId: 1 },
    ]);
    expect(w.waiting).toBeNull();
  });

  it("gives the timeout priority over a ready report arriving at exactly 15 s", () => {
    const w = new RoomWaitController();
    started(w); // a joins at 250
    const paused = { ...ctx, hostPlaying: false };
    expect(
      w.status(15_250, "a", lag(9000, { readyWaitId: 1 }), paused),
    ).toEqual([{ type: "resume", waitId: 1 }]);
  });

  it("does not let a removed member rejoin the same wait with a fresh deadline", () => {
    const w = new RoomWaitController();
    const paused = { ...ctx, hostPlaying: false };
    started(w, "a");
    w.status(300, "b", lag(7000), paused);
    w.status(550, "b", lag(7000), paused);
    w.remove("a");
    w.status(1000, "a", lag(9000), paused);
    expect(w.status(1250, "a", lag(9000), paused)).toEqual([]);
    expect(w.waiting?.waitingFor).toEqual(["b"]);
  });

  it("skip resumes immediately and blocks re-triggering for 60 s", () => {
    const w = new RoomWaitController();
    started(w);
    expect(w.skip(1000)).toEqual([{ type: "resume", waitId: 1 }]);
    w.status(2000, "a", lag(9000), ctx);
    expect(w.status(2250, "a", lag(9000), ctx)).toEqual([]);
    w.status(61_000, "a", lag(9000), ctx);
    expect(w.status(61_250, "a", lag(9000), ctx)).toEqual([
      { type: "startWait", waitId: 2, waitingFor: ["a"] },
    ]);
  });

  it("keep-paused and a host seek end the wait without resuming", () => {
    const w = new RoomWaitController();
    started(w);
    expect(w.keepPaused()).toEqual([{ type: "endWait", waitId: 1 }]);
    started(w, "a", 70_000);
    expect(w.hostSeek()).toEqual([{ type: "endWait", waitId: 2 }]);
    expect(w.keepPaused()).toEqual([]);
  });

  it("the 3rd trigger within 5 minutes neither pauses nor degrades, even while someone else waits; rejected triggers are not counted (T-154)", () => {
    const w = new RoomWaitController();
    started(w, "a", 0);
    w.skip(1_000);
    started(w, "a", 70_000);
    w.skip(71_000);
    started(w, "b", 140_000);
    const paused = { ...ctx, hostPlaying: false };
    w.status(150_000, "a", lag(9000), paused);
    expect(w.status(150_250, "a", lag(9000), paused)).toEqual([]);
    expect(w.waiting?.waitingFor).toEqual(["b"]);
    // 沒有人在等時也不暫停全房。
    w.skip(151_000);
    w.status(160_000, "a", lag(9000), ctx);
    expect(w.status(160_250, "a", lag(9000), ctx)).toEqual([]);
    expect(w.waiting).toBeNull();
    // 被拒絕的觸發不記次數（只記 0.25、70.25 秒兩次真的暫停），所以一直落後也不會被永久排除：
    // 0.25 秒那次滑出 5 分鐘時間窗後就能再觸發一次。
    w.status(300_000, "a", lag(9000), ctx);
    expect(w.status(300_100, "a", lag(9000), ctx)).toEqual([]);
    w.status(300_500, "a", lag(9000), ctx);
    expect(w.status(300_750, "a", lag(9000), ctx)).toEqual([
      { type: "startWait", waitId: 4, waitingFor: ["a"] },
    ]);
    // 紀錄變成 70.25、300.75 秒，下一次要等 70.25 秒那次滑出（370.25 秒）。
    w.skip(301_000);
    w.status(370_000, "a", lag(9000), ctx);
    expect(w.status(370_200, "a", lag(9000), ctx)).toEqual([]);
    w.status(370_500, "a", lag(9000), ctx);
    expect(w.status(370_750, "a", lag(9000), ctx)).toEqual([
      { type: "startWait", waitId: 5, waitingFor: ["a"] },
    ]);
  });

  it("a member removed by the 15 s timeout cannot re-trigger for 60 s and is never degraded (T-154)", () => {
    const w = new RoomWaitController();
    started(w); // a 在 250 ms 加入
    expect(w.tick(15_250)).toEqual([{ type: "resume", waitId: 1 }]);
    w.status(20_000, "a", lag(9000), ctx);
    expect(w.status(20_250, "a", lag(9000), ctx)).toEqual([]);
    // 冷卻到 15_250 + 60_000 = 75_250 ms 為止。
    w.status(75_000, "a", lag(9000), ctx);
    expect(w.status(75_200, "a", lag(9000), ctx)).toEqual([]);
    w.status(75_500, "a", lag(9000), ctx);
    expect(w.status(75_750, "a", lag(9000), ctx)).toEqual([
      { type: "startWait", waitId: 2, waitingFor: ["a"] },
    ]);
  });

  it("forgets triggers older than 5 minutes and keeps counts across removal (reconnect)", () => {
    const w = new RoomWaitController();
    started(w, "a", 0);
    w.remove("a");
    started(w, "a", 70_000);
    w.skip(71_000);
    w.status(400_000, "a", lag(9000), ctx);
    expect(w.status(400_250, "a", lag(9000), ctx)).toEqual([
      { type: "startWait", waitId: 3, waitingFor: ["a"] },
    ]);
  });

  it("resumes when the last listed member is removed", () => {
    const w = new RoomWaitController();
    started(w);
    expect(w.remove("a")).toEqual([{ type: "resume", waitId: 1 }]);
    w.reset();
    expect(w.waiting).toBeNull();
  });
});
