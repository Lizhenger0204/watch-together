import { expect, it } from "vitest";
import type { HostPeerSession } from "../host/peer-session";
import { SwarmRoomBudget } from "./host-budget";

// 附錄 D §8 的配速、§4 第 5 點的短缺降層（連續 2 個 10 秒規劃窗）。
const M = 1_000_000;
const session = (config = 1, bitrate = 40 * M) =>
  ({
    tier: "passthrough",
    currentSource: { config, bitrate },
    link: { path: () => "direct" },
  }) as unknown as HostPeerSession;

function room(ids: string[]) {
  const sessions = new Map(ids.map((id) => [id, session()]));
  const budget = new SwarmRoomBudget({
    uploadBps: () => 110 * M,
    liveBitrate: () => 8 * M,
    sessions: () => sessions,
    eligible: () => true,
  });
  for (const id of ids) budget.join(id);
  return { budget, sessions };
}

it("caps direct viewers at p_c between the watermarks and adds the catch-up balance while fast-filling", () => {
  const { budget, sessions } = room(["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) budget.relay(id, true, 100);
  const a = sessions.get("a")!;
  // p_c = 1.1 × 40；B = 77，k = 1 直送 44 ⇒ 追趕餘額 33。
  expect(budget.rate("a", a, false)).toBeCloseTo(44 * M);
  expect(budget.rate("a", a, true)).toBeCloseTo(44 * M + 33 * M);
});

it("shares one catch-up pool across overlapping swarm starts", () => {
  const { budget, sessions } = room(["a", "b", "c"]);
  const [a, b, c] = [...sessions.values()];
  Object.assign(a!, { catchingUp: true });
  Object.assign(b!, { catchingUp: true });
  for (const id of sessions.keys()) budget.relay(id, true, 100);

  expect(budget.rate("a", a!, true)).toBeCloseTo(60.5 * M);
  expect(budget.rate("b", b!, true)).toBeCloseTo(60.5 * M);
  expect(budget.rate("c", c!, false)).toBeCloseTo(44 * M);
});

it("counts a viewer paused for its own buffer as willing, but not one that turned relaying off", () => {
  const { budget } = room(["a", "b", "c"]);
  budget.relay("a", false, 50, "self");
  budget.relay("b", false, 50, "manual");
  expect(budget.capacity("a")).toBe(0);
  const group = budget.compute().groups.get(1)!;
  expect(group.uploadBps).toBe(25 * M);
});

it("degrades the smallest uploader (latest joined on ties) after two short planning windows", () => {
  const { budget, sessions } = room(["a", "b", "c"]);
  budget.relay("a", true, 100);
  // b、c 都不轉送：上傳預算 50 < 1.1 × 2 × 44 ⇒ 短缺。
  expect(budget.tick(0)).toBeNull();
  expect(budget.tick(10_000)).toBeNull(); // 第 1 窗短缺
  expect(budget.tick(20_000)).toBe("c"); // 第 2 窗短缺：最晚加入、不轉送
  expect(budget.isDegraded("c", sessions.get("c")!)).toBe(true);
  expect(budget.compute().groups.get(1)!.size).toBe(2);
  // 降層的人不在散布群，但房主仍整份直送給他：計入 R_fix。
  expect(budget.fixedBps()).toBeCloseTo(1.1 * 40 * M);
  // 換到第二層（別的 config）後重新參與那一群。
  sessions.set("c", session(2, 8 * M));
  expect(budget.isDegraded("c", sessions.get("c")!)).toBe(false);
  expect(budget.compute().groups.get(2)!.size).toBe(1);
  expect(budget.fixedBps()).toBe(0);
});

it("counts direct viewers outside the swarm (no swarm:hello, over TURN) as fixed host load", () => {
  const sessions = new Map([
    ["a", session()],
    ["old", session()],
  ]);
  const budget = new SwarmRoomBudget({
    uploadBps: () => 110 * M,
    liveBitrate: () => 8 * M,
    sessions: () => sessions,
    eligible: (id) => id !== "old",
  });
  expect(budget.fixedBps()).toBeCloseTo(1.1 * 40 * M);
  expect(budget.compute().groups.get(1)!.size).toBe(1);
  // 還在協商（房主還沒收到他的 swarm:hello）的人不算，免得其他人瞬間失去直送席位。
  sessions.set("old", { ...session(), tier: "pending" } as HostPeerSession);
  expect(budget.fixedBps()).toBe(0);
});

it("degrades the download-only viewer even when they joined first", () => {
  const { budget } = room(["a", "b", "c"]);
  budget.relay("a", false, 0, "manual");
  budget.relay("b", true, 30);
  budget.relay("c", true, 30);
  budget.tick(0);
  budget.tick(10_000);
  expect(budget.tick(20_000)).toBe("a");
});

it("does not degrade when the shortage clears within a window", () => {
  const { budget } = room(["a", "b", "c"]);
  budget.relay("a", true, 100);
  budget.tick(0);
  expect(budget.tick(10_000)).toBeNull();
  budget.relay("b", true, 100);
  expect(budget.tick(20_000)).toBeNull();
  expect(budget.tick(30_000)).toBeNull();
});

it("treats host fallback for unreachable neighbours as a shortage and degrades after two windows", () => {
  const { budget } = room(["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) budget.relay(id, true, 100);
  // 預算看起來夠，但鄰居都連不上：一大半的塊找不到來源、改由房主補送。
  budget.tick(0);
  budget.planned(1, 3_000_000, 2_000_000);
  expect(budget.tick(10_000)).toBeNull();
  budget.planned(1, 3_000_000, 2_000_000);
  expect(budget.tick(20_000)).toBe("c");
});

it("does not count a small host top-up as a shortage", () => {
  const { budget } = room(["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) budget.relay(id, true, 100);
  budget.tick(0);
  for (const at of [10_000, 20_000, 30_000]) {
    budget.planned(1, 3_000_000, 200_000);
    expect(budget.tick(at)).toBeNull();
  }
});
