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

it("paces direct viewers at 1.5× media in steady state and adds the catch-up balance", () => {
  const { budget, sessions } = room(["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) budget.relay(id, true, 100);
  const a = sessions.get("a")!;
  expect(budget.rate("a", a, false)).toBeCloseTo(60 * M);
  // B = 77，k = 1 直送 44 ⇒ 追趕餘額 33。
  expect(budget.rate("a", a, true)).toBeCloseTo(44 * M + 33 * M);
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
  const { budget } = room(["a", "b", "c"]);
  budget.relay("a", true, 100);
  // b、c 都不轉送：上傳預算 50 < 1.1 × 2 × 44 ⇒ 短缺。
  expect(budget.tick(0)).toBeNull();
  expect(budget.tick(10_000)).toBeNull(); // 第 1 窗短缺
  expect(budget.tick(20_000)).toBe("c"); // 第 2 窗短缺：最晚加入、不轉送
  expect(budget.isDegraded("c")).toBe(true);
  expect(budget.compute().groups.get(1)!.size).toBe(2);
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
