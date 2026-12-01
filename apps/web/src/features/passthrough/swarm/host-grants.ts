/**
 * 房主端的出站指派（ADR 0007 附錄 D §4 第 4 點）：先送 `grant` 給來源、收到 `granted` 才放進接收端的
 * `seg.sources`；撤銷時改回房主補送。
 */
import type { HostPeerSession } from "../host/peer-session";
import type { HostMessage } from "../protocol/messages";
import type { TrackId } from "../request/plan";
import { mergeHostRanges } from "./host-audit";
import type { AuditableGrant } from "./integrity";

export type Segment = Extract<HostMessage, { type: "seg" }>;
export type Grant = AuditableGrant & {
  epoch: number;
  firstAt: number;
  rateBps: number;
  ack: (received: boolean) => void;
  acked: boolean;
};
type Run = {
  from: string;
  to: string;
  pieces: [number, number];
  start: number;
  end: number;
  rateBps: number;
};

const GRANT_ACK_MS = 1000;

export class SwarmGrants {
  private grants = new Map<number, Grant>();
  private grantId = 0;
  /** 每位收看者每段最近一次送出的 `seg`（改派時改寫 `sources` 再送）。 */
  readonly assignments = new Map<
    string,
    { segment: Segment; session: HostPeerSession }
  >();

  constructor(
    private readonly env: {
      now(): number;
      roster(id: string): HostPeerSession | undefined;
      /** 這一對目前能指派（直連鄰居、沒被封鎖、來源沒卡住）。 */
      usable(from: string, to: string, now: number): boolean;
    },
  ) {}

  usable(from: string, to: string, now: number) {
    return this.env.usable(from, to, now);
  }

  get(id: number) {
    return this.grants.get(id);
  }

  values() {
    return this.grants.values();
  }

  /** 有效：房主發給 `from`、沒撤銷、沒過期。 */
  live(id: number, from: string, now = this.env.now()) {
    const grant = this.grants.get(id);
    return (
      !!grant && grant.from === from && !grant.revoked && grant.expiresAt > now
    );
  }

  expire(now: number) {
    for (const [id, grant] of this.grants)
      if (grant.expiresAt < now - 30_000) this.grants.delete(id);
  }

  /** 撤銷符合條件的指派；`replace` = 已送出的改回房主補送。 */
  revokeWhere(match: (grant: Grant) => boolean, replace: boolean) {
    for (const grant of this.grants.values())
      if (match(grant)) this.revoke(grant, replace);
  }

  newEpoch(session: HostPeerSession) {
    this.revokeWhere((g) => g.to === session.link.memberId, false);
    for (const [key, binding] of this.assignments)
      if (binding.session === session) this.assignments.delete(key);
  }

  prune() {
    const now = this.env.now();
    this.revokeWhere((g) => !this.env.usable(g.from, g.to, now), true);
  }

  async issue(
    segment: Segment,
    track: TrackId,
    run: Run,
    receiver: HostPeerSession,
  ) {
    const source = this.env.roster(run.from);
    if (!source || !this.env.usable(run.from, run.to, this.env.now())) return;
    const grantId = ++this.grantId;
    const expiresAt = Math.max(this.env.now() + 3500, run.end + 1500);
    const request = {
      type: "grant" as const,
      grantId,
      config: segment.config,
      index: segment.index,
      track,
      to: run.to,
      pieces: run.pieces,
      edgeRateBps: run.rateBps,
      expiresAt,
    };
    const received = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), GRANT_ACK_MS);
      this.grants.set(grantId, {
        ...request,
        id: grantId,
        from: run.from,
        epoch: receiver.currentEpoch,
        rateBps: run.rateBps,
        firstAt: run.start,
        revoked: false,
        acked: false,
        ack: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      });
    });
    source.sendSwarm(request);
    const ok = await received;
    const grant = this.grants.get(grantId);
    if (!grant) return;
    if (!ok || grant.revoked || receiver.currentEpoch !== grant.epoch) {
      this.revoke(grant, false);
      return;
    }
    grant.acked = true;
    return grant;
  }

  revoke(grant: Grant, replace: boolean) {
    if (grant.revoked) return;
    grant.revoked = true;
    grant.ack(false);
    this.env
      .roster(grant.from)
      ?.sendSwarm({ type: "revoke", grantId: grant.id });
    if (!replace || !grant.acked) return;
    const current = this.assignments.get(
      `${grant.to}:${grant.config}:${grant.index}`,
    );
    if (
      !current ||
      current.session.currentEpoch !== grant.epoch ||
      current.session.currentSource?.config !== grant.config
    )
      return;
    current.segment = {
      ...current.segment,
      sources: mergeHostRanges(
        (current.segment.sources ?? []).map((r) =>
          "grantId" in r && r.grantId === grant.id
            ? { from: "host", track: grant.track, pieces: grant.pieces }
            : r,
        ),
      ),
    };
    current.session.sendSwarm(current.segment);
  }
}
