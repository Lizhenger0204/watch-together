import type { PieceAddress } from "./cache";

const REPORT_MS = 60_000;
const QUARANTINE_MS = 600_000;
const AUDIT_MS = 5000;
const GRANT_GRACE_MS = 30_000;

export type AuditableGrant = Omit<PieceAddress, "piece"> & {
  id: number;
  from: string;
  to: string;
  pieces: [number, number];
  expiresAt: number;
  revoked: boolean;
};
type Report = PieceAddress & { peer: string; grantId: number };
type Audit = PieceAddress & {
  id: number;
  peer: string;
  expiresAt: number;
  size: number;
  expected: Uint8Array;
};
type Quarantine = { until: number; attempted: boolean };

/** 檢舉只影響暫時指派；永久撤銷須有房主自己的位元組證據。 */
export class SwarmIntegrity {
  private reports = new Map<string, number>();
  private senders = new Map<string, number[]>();
  private isolated = new Map<string, Quarantine>();
  private excluded = new Set<string>();
  private audits = new Map<number, Audit>();
  private auditId = 0;

  reset() {
    this.reports.clear();
    this.senders.clear();
    this.isolated.clear();
    this.excluded.clear();
    this.audits.clear();
  }

  report(
    by: string,
    report: Report,
    grant: AuditableGrant | undefined,
    now: number,
  ) {
    if (
      !grant ||
      grant.revoked ||
      grant.id !== report.grantId ||
      grant.from !== report.peer ||
      grant.to !== by ||
      grant.expiresAt + GRANT_GRACE_MS <= now ||
      grant.config !== report.config ||
      grant.index !== report.index ||
      grant.track !== report.track ||
      report.piece < grant.pieces[0] ||
      report.piece >= grant.pieces[1]
    )
      return false;
    const key = [report.peer, by, report.config, report.index].join(":");
    for (const [k, until] of this.reports)
      if (until <= now) this.reports.delete(k);
    if (this.reports.has(key)) return false;
    const history = (this.senders.get(by) ?? []).filter(
      (t) => t > now - REPORT_MS,
    );
    if (history.length >= 3) return false;
    this.senders.set(by, [...history, now]);
    this.reports.set(key, now + QUARANTINE_MS);
    const reporters = new Set(
      [...this.reports.keys()]
        .filter((k) => k.startsWith(report.peer + ":"))
        .map((k) => k.split(":")[1]),
    );
    if (
      reporters.size >= 2 &&
      (this.isolated.get(report.peer)?.until ?? 0) <= now
    )
      this.isolated.set(report.peer, {
        until: now + QUARANTINE_MS,
        attempted: false,
      });
    return true;
  }

  allowed(from: string, to: string, now: number) {
    return (
      !this.excluded.has(from) &&
      (this.isolated.get(from)?.until ?? 0) <= now &&
      ![...this.reports].some(
        ([k, until]) => k.startsWith(`${from}:${to}:`) && until > now,
      )
    );
  }

  startAudit(
    peer: string,
    address: PieceAddress,
    bytes: Uint8Array,
    now: number,
  ): Audit | undefined {
    const info = this.isolated.get(peer);
    if (!info || info.until <= now || info.attempted || this.excluded.has(peer))
      return;
    info.attempted = true;
    const audit = {
      ...address,
      peer,
      id: ++this.auditId,
      expiresAt: now + AUDIT_MS,
      size: bytes.byteLength,
      expected: bytes,
    };
    this.audits.set(audit.id, audit);
    return audit;
  }

  audit(id: number, peer: string, address: PieceAddress, now: number) {
    const audit = this.audits.get(id);
    if (
      !audit ||
      audit.peer !== peer ||
      audit.expiresAt <= now ||
      audit.config !== address.config ||
      audit.track !== address.track ||
      audit.index !== address.index ||
      audit.piece !== address.piece
    )
      return;
    return audit;
  }

  complete(
    id: number,
    peer: string,
    address: PieceAddress,
    data: Uint8Array,
    now: number,
  ) {
    const audit = this.audit(id, peer, address, now);
    if (!audit || data.byteLength !== audit.size) return "invalid";
    this.audits.delete(id);
    if (audit.expected.every((b, i) => b === data[i])) {
      this.isolated.delete(peer);
      return "pass";
    }
    this.excluded.add(peer);
    return "exclude";
  }

  expire(now: number) {
    for (const [id, audit] of this.audits)
      if (audit.expiresAt <= now) this.audits.delete(id);
  }
}
