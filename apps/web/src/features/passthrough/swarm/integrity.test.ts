import { describe, expect, it } from "vitest";
import { SwarmIntegrity, type AuditableGrant } from "./integrity";

// 附錄 D §5 的三種處置分開驗收：(b) 只有檢舉時只採第 1、2 級並如期恢復；(c) 房主抽查不符才撤銷。
const MIN = 60_000;
const grant = (id: number, from: string, to: string): AuditableGrant => ({
  id,
  from,
  to,
  config: 1,
  index: 4,
  track: 0,
  pieces: [0, 4],
  expiresAt: 10_000,
  revoked: false,
});
const report = (grantId: number, peer: string, piece = 1) => ({
  peer,
  grantId,
  config: 1,
  index: 4,
  track: 0 as const,
  piece,
});
const address = { config: 1, index: 4, track: 0 as const, piece: 0 };

describe("SwarmIntegrity", () => {
  it("accepts only reports that match a live grant from that peer to the reporter", () => {
    const i = new SwarmIntegrity();
    const g = grant(1, "bad", "a");
    expect(i.report("b", report(1, "bad"), g, 0)).toBe(false); // 不是接收者
    expect(i.report("a", report(1, "x"), g, 0)).toBe(false); // 來源不符
    expect(i.report("a", report(1, "bad", 9), g, 0)).toBe(false); // 不在範圍
    expect(i.report("a", report(1, "bad"), { ...g, revoked: true }, 0)).toBe(
      false,
    );
    expect(i.report("a", report(1, "bad"), g, 40_001)).toBe(false); // 過期超過 30 秒
    expect(i.report("a", report(1, "bad"), g, 0)).toBe(true);
    expect(i.report("a", report(1, "bad", 2), g, 0)).toBe(false); // 同一段只算一次
  });

  it("one report blocks only that pair for 10 minutes", () => {
    const i = new SwarmIntegrity();
    expect(i.report("a", report(1, "bad"), grant(1, "bad", "a"), 0)).toBe(true);
    expect(i.allowed("bad", "a", 1000)).toBe(false);
    expect(i.allowed("bad", "b", 1000)).toBe(true);
    expect(i.allowed("bad", "a", 10 * MIN)).toBe(true);
  });

  it("reports from two people quarantine the peer for 10 minutes, then it recovers", () => {
    const i = new SwarmIntegrity();
    i.report("a", report(1, "bad"), grant(1, "bad", "a"), 0);
    i.report("b", report(2, "bad"), grant(2, "bad", "b"), 1000);
    expect(i.allowed("bad", "c", 2000)).toBe(false); // 隔離：不當任何人的來源
    expect(i.allowed("bad", "c", 1000 + 10 * MIN)).toBe(true);
  });

  it("limits each reporter to 3 accepted reports per minute", () => {
    const i = new SwarmIntegrity();
    for (let n = 0; n < 3; n++)
      expect(
        i.report(
          "a",
          { ...report(n + 1, `p${n}`) },
          grant(n + 1, `p${n}`, "a"),
          n,
        ),
      ).toBe(true);
    expect(i.report("a", report(9, "p9"), grant(9, "p9", "a"), 10)).toBe(false);
    expect(
      i.report(
        "a",
        report(9, "p9"),
        { ...grant(9, "p9", "a"), expiresAt: 2 * MIN },
        MIN + 1,
      ),
    ).toBe(true);
  });

  it("audits a quarantined peer: matching bytes lift quarantine, mismatching bytes exclude for the session", () => {
    const expected = Uint8Array.of(1, 2, 3);
    const quarantine = (i: SwarmIntegrity) => {
      i.report("a", report(1, "bad"), grant(1, "bad", "a"), 0);
      i.report("b", report(2, "bad"), grant(2, "bad", "b"), 0);
    };
    const honest = new SwarmIntegrity();
    quarantine(honest);
    const audit = honest.startAudit("bad", address, expected, 0)!;
    expect(honest.complete(audit.id, "bad", address, expected, 100)).toBe(
      "pass",
    );
    expect(honest.allowed("bad", "c", 200)).toBe(true);

    const liar = new SwarmIntegrity();
    quarantine(liar);
    const caught = liar.startAudit("bad", address, expected, 0)!;
    expect(
      liar.complete(caught.id, "bad", address, Uint8Array.of(1, 2, 4), 100),
    ).toBe("exclude");
    expect(liar.allowed("bad", "c", 60 * MIN)).toBe(false);
  });

  it("does not punish a timed-out audit beyond the quarantine", () => {
    const i = new SwarmIntegrity();
    i.report("a", report(1, "bad"), grant(1, "bad", "a"), 0);
    i.report("b", report(2, "bad"), grant(2, "bad", "b"), 0);
    const audit = i.startAudit("bad", address, Uint8Array.of(1), 0)!;
    i.expire(6000);
    expect(i.complete(audit.id, "bad", address, Uint8Array.of(1), 6000)).toBe(
      "invalid",
    );
    expect(
      i.startAudit("bad", address, Uint8Array.of(1), 7000),
    ).toBeUndefined(); // 這段期間不再抽查
    expect(i.allowed("bad", "c", 10 * MIN)).toBe(true);
  });
});
