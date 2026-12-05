import { indexBitrate, MAX_CHANNEL_RATE_BPS } from "../budget/pace";
import type { HostPeerSession } from "../host/peer-session";
import type { Grant, SwarmGrants } from "./host-grants";

type Roster = (peerId: string) => HostPeerSession | undefined;

/** 已核發的鄰居指派也要遵守接收者目前的水位（附錄 D §4）。 */
export class SwarmHostRate {
  private caps = new Map<string, Map<string, number>>();

  reset() {
    this.caps.clear();
  }

  newEpoch(to: string, roster: Roster) {
    for (const from of this.caps.get(to)?.keys() ?? [])
      this.sendEdge(from, to, MAX_CHANNEL_RATE_BPS, roster);
    this.caps.delete(to);
  }

  syncStatus(input: {
    session: HostPeerSession;
    grants: SwarmGrants;
    roster: Roster;
    now: number;
    hostRateBps: number;
  }) {
    const { session, grants, roster, now, hostRateBps } = input;
    const to = session.link.memberId;
    const source = session.currentSource;
    const epoch = session.currentEpoch;
    if (!source || epoch < 0) return;
    const isCurrent = (g: Grant) =>
      g.to === to && g.config === source.config && g.epoch === epoch;

    if (session.paceMode === "pause")
      grants.revokeWhere(
        (g) => isCurrent(g) && !session.permitsSegment(g.index),
        true,
      );

    const byFrom = new Map<string, Grant[]>();
    if (session.paceMode !== "fill") {
      for (const grant of grants.values()) {
        if (
          !isCurrent(grant) ||
          !grants.live(grant.id, grant.from, now) ||
          !session.permitsSegment(grant.index)
        )
          continue;
        const existing = byFrom.get(grant.from);
        if (existing) existing.push(grant);
        else byFrom.set(grant.from, [grant]);
      }
    }

    const prior = this.caps.get(to) ?? new Map<string, number>();
    const next = new Map<string, number>();
    if (byFrom.size > 0) {
      const local = Math.min(
        ...[...byFrom.values()]
          .flat()
          .map(({ index }) =>
            indexBitrate(
              source.model.plan.rows,
              index,
              source.store.tracks(),
              (track, i) => source.store.size(track, i),
              source.bitrate,
            ),
          ),
      );
      const cap = Math.min(MAX_CHANNEL_RATE_BPS, local / byFrom.size);
      for (const [from, list] of byFrom)
        if (cap > 0 && list.some((g) => g.rateBps > cap)) next.set(from, cap);
    }

    const edges: { from: string; edgeRateBps: number }[] = [];
    for (const from of new Set([...prior.keys(), ...next.keys()])) {
      const cap = next.get(from) ?? MAX_CHANNEL_RATE_BPS;
      if (cap === (prior.get(from) ?? MAX_CHANNEL_RATE_BPS)) continue;
      this.sendEdge(from, to, cap, roster);
      edges.push({ from, edgeRateBps: cap });
    }
    if (next.size > 0) this.caps.set(to, next);
    else this.caps.delete(to);

    for (let start = 0; start < edges.length; start += 3)
      session.sendSwarm({
        type: "rate",
        config: source.config,
        epoch,
        hostRateBps: Math.max(0, Math.round(hostRateBps)),
        edges: edges.slice(start, start + 3),
      });
  }

  private sendEdge(
    from: string,
    to: string,
    edgeRateBps: number,
    roster: Roster,
  ) {
    roster(from)?.sendSwarm({ type: "edge", to, edgeRateBps });
  }
}
