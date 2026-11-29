import type { Member, Mode, ServerMessage } from "@project/shared";
import type { SignalAck } from "../../../lib/signal";
import type { HostPeerSession } from "../host/peer-session";
import { pieceCount, pieceSize } from "../protocol/constants";
import type {
  HostMessage,
  StateMessage,
  ViewerMessage,
} from "../protocol/messages";
import type { SourceAssignment } from "../protocol/swarm-messages";
import type { TrackId } from "../request/plan";
import { expectedTime } from "../sync/display-time";
import { mergeHostRanges, SwarmHostAudit, type Have } from "./host-audit";
import { SwarmRoomBudget } from "./host-budget";
import { SwarmHostPairs, type SwarmHostRequest } from "./host-pairs";
import { SwarmIntegrity, type AuditableGrant } from "./integrity";
import { assignmentRuns, schedulePieces } from "./schedule";

type Segment = Extract<HostMessage, { type: "seg" }>;
type MemberStatus = Extract<ViewerMessage, { type: "status" }>;
type Offer = { session: HostPeerSession; segment: Segment };
type Work = {
  offers: Map<string, Offer>;
  timer: ReturnType<typeof setTimeout>;
};
type Grant = AuditableGrant & {
  epoch: number;
  firstAt: number;
  rateBps: number;
  ack: (received: boolean) => void;
  acked: boolean;
};
/** 同一段的公告合併後一起規劃：急件只等一下，預讀等過一輪 status（250 ms）讓大家進同一棵樹。 */
const PLAN_COALESCE_MS = { urgent: 40, lead: 300 };
const PLAN_WINDOW_MS = 10_000;
const GRANT_ACK_MS = 1000;
const HAVE_MS = 2000;
const DEFAULT_SIGNAL_MS = 600;

/** 房主負責控制、片段來源與期限；資料本身仍由收看者按有效指派向來源請求。 */
export class SwarmHost {
  private optedIn = false;
  private networkOn = false;
  private liveId: number | null = null;
  private mode: Mode = "p2p";
  private viewers: readonly Member[] = [];
  private roster = new Map<string, HostPeerSession>();
  private announcedMode = new WeakSet<HostPeerSession>();
  private readonly budget = new SwarmRoomBudget({
    uploadBps: () => this.env.uploadBps(),
    liveBitrate: () => this.env.liveBitrate(),
    sessions: () => this.roster,
    eligible: (id, session) =>
      session.link.path() === "direct" &&
      this.viewers.some((m) => m.memberId === id && m.swarm),
  });
  /** 每段每軌已由房主直送的收看者數（附錄 D §8 的 `k`）。 */
  private directs = new Map<string, number>();
  private haves = new Map<string, Have>();
  private lastStatus = new Map<string, MemberStatus>();
  private pending = new Map<string, Work>();
  private assignments = new Map<
    string,
    { segment: Segment; session: HostPeerSession }
  >();
  private grants = new Map<number, Grant>();
  private edgeTimes = new Map<string, number>();
  private grantId = 0;
  private seekId: number | null = null;
  private integrity = new SwarmIntegrity();
  private audits = new SwarmHostAudit({
    integrity: this.integrity,
    now: () => this.env.now(),
    exclude: (peer) => this.pairs.exclude(peer),
  });
  private readonly pairs: SwarmHostPairs;
  private listeners = new Set<() => void>();
  private hostNextAt = 0;

  constructor(
    private readonly env: {
      request(message: SwarmHostRequest): Promise<SignalAck>;
      now(): number;
      uploadBps(): number;
      liveBitrate(): number;
      state(): StateMessage | null;
      rebalance(): void;
    },
  ) {
    this.pairs = new SwarmHostPairs({
      request: env.request,
      direct: (id) => this.roster.get(id)?.canSwarm ?? false,
      mode: (on) => this.setNetwork(on),
      hint: (to, peer, pairId) =>
        this.roster.get(to)?.sendSwarm({ type: "pairHint", peer, pairId }),
      changed: () => this.pruneGrants(),
    });
  }

  getOptedIn = () => this.optedIn;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setOptedIn = (on: boolean) => {
    if (this.optedIn === on) return;
    this.optedIn = on;
    this.pairs.setEnabled(on);
    for (const listener of this.listeners) listener();
  };

  signal(message: ServerMessage) {
    switch (message.type) {
      case "room:snapshot":
        if (message.you.role !== "host") return;
        this.mode = message.room.mode;
        this.setLive(message.stream.liveId ?? null);
        return this.setMembers(message.members);
      case "room:updated":
        this.mode = message.room.mode;
        return this.updateLive();
      case "stream:status":
        this.liveId = message.live ? (message.liveId ?? this.liveId) : null;
        return this.updateLive();
      case "room:members":
        return this.setMembers(message.members);
    }
  }

  disconnected() {
    this.setLive(null);
  }

  private setLive(id: number | null) {
    this.liveId = id;
    this.updateLive();
  }
  private updateLive() {
    this.pairs.setLive(this.mode === "p2p" ? this.liveId : null);
  }
  private setMembers(members: readonly Member[]) {
    this.viewers = members;
    this.pairs.setMembers(members);
    this.syncMode();
  }

  private setNetwork(on: boolean) {
    if (this.networkOn === on) return;
    this.networkOn = on;
    this.syncMode();
    if (!on) {
      for (const grant of this.grants.values()) this.revoke(grant, true);
      this.assignments.clear();
      this.edgeTimes.clear();
      this.directs.clear();
      this.budget.reset();
      this.haves.clear();
      this.integrity.reset();
    }
    this.env.rebalance();
  }

  update(session: HostPeerSession, removed = false) {
    const id = session.link.memberId;
    if (removed) {
      if (this.roster.get(id) !== session) return;
      this.roster.delete(id);
      this.budget.remove(id);
      this.haves.delete(id);
      this.lastStatus.delete(id);
    } else {
      this.track(session);
    }
    this.syncMode();
    this.pairs.update();
    this.pruneGrants();
  }

  private track(session: HostPeerSession) {
    this.roster.set(session.link.memberId, session);
    this.budget.join(session.link.memberId);
  }

  private syncMode() {
    for (const [id, session] of this.roster) {
      const on =
        this.networkOn &&
        session.canSwarm &&
        !this.budget.isDegraded(id) &&
        this.viewers.some((m) => m.memberId === id && m.swarm);
      if (on === this.announcedMode.has(session)) continue;
      if (on) this.announcedMode.add(session);
      else this.announcedMode.delete(session);
      session.sendSwarm({ type: "swarmMode", on });
    }
  }

  status(session: HostPeerSession, message: MemberStatus) {
    if (!this.networkOn || !session.canSwarm) return;
    this.lastStatus.set(session.link.memberId, message);
    const now = this.env.now();
    this.integrity.expire(now);
    for (const [id, grant] of this.grants)
      if (grant.expiresAt < now - 30_000) this.grants.delete(id);
    // 連續兩個規劃窗短缺：降一位、從頭重算（附錄 D §4 第 5 點）。
    const degraded = this.budget.tick(now);
    if (degraded) {
      for (const grant of this.grants.values())
        if (grant.from === degraded || grant.to === degraded)
          this.revoke(grant, true);
      this.syncMode();
      this.env.rebalance();
    }
  }

  newEpoch(session: HostPeerSession) {
    for (const grant of this.grants.values())
      if (grant.to === session.link.memberId) this.revoke(grant, false);
    for (const [key, binding] of this.assignments)
      if (binding.session === session) this.assignments.delete(key);
  }

  control(session: HostPeerSession, message: ViewerMessage) {
    if (!this.networkOn || !session.canSwarm) return;
    const id = session.link.memberId;
    switch (message.type) {
      case "peerOpen":
      case "peerClosed":
        return this.pairs.accept(
          id,
          message.peer,
          message.pairId,
          message.type === "peerOpen",
        );
      case "relay":
        this.budget.relay(id, message.on, message.upMbps, message.reason);
        if (!message.on)
          for (const grant of this.grants.values())
            if (grant.from === id) this.revoke(grant, true);
        this.env.rebalance();
        return;
      case "have":
        if (message.config === session.currentSource?.config)
          this.haves.set(id, { ...message, at: this.env.now() });
        return;
      case "granted": {
        const grant = this.grants.get(message.grantId);
        if (grant?.from === id && !grant.revoked) grant.ack(true);
        return;
      }
      case "where": {
        const grant = this.grants.get(message.grantId ?? 0);
        if (
          grant &&
          id === grant.to &&
          grant.epoch === message.epoch &&
          message.epoch === session.currentEpoch &&
          grant.config === message.config &&
          grant.index === message.index &&
          grant.track === message.track &&
          !grant.revoked &&
          grant.expiresAt > this.env.now()
        )
          this.revoke(grant, true);
        return;
      }
      case "bad": {
        const grant = this.grants.get(message.grantId);
        if (!this.integrity.report(id, message, grant, this.env.now())) return;
        this.pruneGrants();
        void this.startAudit(message.peer).catch(() => {});
      }
    }
  }

  announce(session: HostPeerSession, segment: Segment) {
    if (!this.networkOn || !session.canSwarm) return session.sendSwarm(segment);
    const key = `${segment.config}:${segment.index}`;
    let work = this.pending.get(key);
    if (!work) {
      const delay = this.urgent(session, segment.index)
        ? PLAN_COALESCE_MS.urgent
        : PLAN_COALESCE_MS.lead;
      work = {
        offers: new Map(),
        timer: setTimeout(() => {
          this.pending.delete(key);
          void this.plan(work!.offers).catch(() => {
            for (const offer of work!.offers.values())
              offer.session.sendSwarm(offer.segment);
          });
        }, delay),
      };
      this.pending.set(key, work);
    }
    work.offers.set(session.link.memberId, { session, segment });
  }

  private urgent(session: HostPeerSession, index: number) {
    const state = this.env.state();
    const row = session.currentSource?.model.plan.rows[index];
    if (!state || !row || !this.lastStatus.get(session.link.memberId)?.aligned)
      return true;
    return row[0] < expectedTime(state, this.env.now(), 0) + 3;
  }

  /** 開啟散布時的配速（附錄 D §8）；undefined = 照附錄 C §5。 */
  rate(session: HostPeerSession, catchingUp: boolean) {
    if (!this.networkOn) return;
    this.track(session);
    return this.budget.rate(session.link.memberId, session, catchingUp);
  }

  pace = async (bytes: number) => {
    if (!this.networkOn) return;
    const bps = this.env.uploadBps() * 0.7 - this.budget.fixedBps();
    const now = this.env.now();
    const start = Math.max(this.hostNextAt, now - 50);
    this.hostNextAt = start + (bytes * 8000) / Math.max(8_000, bps);
    if (start > now + 15)
      await new Promise<void>((resolve) =>
        setTimeout(resolve, start - now - 15),
      );
  };

  private async plan(offers: Map<string, Offer>) {
    const first = offers.values().next().value;
    if (!first) return;
    const { segment, session } = first;
    const now = this.env.now();
    const state = this.env.state();
    const budgets = this.budget.compute();
    const allocation = budgets.group(segment.config);
    const row = session.currentSource?.model.plan.rows[segment.index];
    if (!this.networkOn || !state || !allocation || !row) {
      for (const offer of offers.values())
        offer.session.sendSwarm(offer.segment);
      return;
    }
    const seek = this.seekId !== null && this.seekId !== state.seekId;
    if (seek) {
      this.edgeTimes.clear();
      this.directs.clear();
    }
    this.seekId = state.seekId;
    for (const [edge, end] of this.edgeTimes)
      if (end < now) this.edgeTimes.delete(edge);
    const E = expectedTime(state, now, 0);
    const urgent = row[0] < E + 3 || state.waitingFor.length > 0;
    const haves = (id: string) => {
      const have = this.haves.get(id);
      return (
        have &&
        have.config === segment.config &&
        now - have.at <= HAVE_MS &&
        have.ranges.some(
          ([from, to]) => from <= segment.index && segment.index < to,
        )
      );
    };
    const ordered = [...offers.keys()];
    const rotation = segment.index % ordered.length;
    const roots = [
      ...ordered.slice(rotation),
      ...ordered.slice(0, rotation),
    ].sort(
      (a, b) =>
        Number(this.budget.capacity(b) > 0) -
        Number(this.budget.capacity(a) > 0),
    );
    const audience = [...this.roster]
      .filter(
        ([id, viewer]) =>
          viewer.canSwarm &&
          viewer.currentSource?.config === segment.config &&
          (offers.has(id) || haves(id)),
      )
      .map(([id]) => {
        const waiting = state.waitingFor.includes(id);
        const catchingUp = !this.lastStatus.get(id)?.aligned;
        const until =
          now +
          ((row[0] - E) / Math.max(0.01, state.rate) - (urgent ? 1 : 3)) * 1000;
        return {
          id,
          uploadBps: this.budget.capacity(id),
          hasPiece: () => !offers.has(id) && Boolean(haves(id)),
          deadline: waiting
            ? now + 14_000
            : catchingUp || !state.playing
              ? now + PLAN_WINDOW_MS
              : Math.max(now + 1500, until),
        };
      });
    const sourceLists = new Map<string, SourceAssignment[]>();
    for (const id of ordered) sourceLists.set(id, []);
    for (const t of segment.tracks) {
      // 每段只直送 k 份（附錄 D §8）；先到的人已用掉的席位，後到的人改由持有者轉送。
      const seats = `${segment.config}:${segment.index}:${t.track}`;
      const free = Math.max(
        0,
        allocation.direct - (this.directs.get(seats) ?? 0),
      );
      const rootsForTrack = seek && urgent ? roots : roots.slice(0, free);
      const scheduled = schedulePieces({
        audience,
        roots: rootsForTrack,
        rotateRoots: seek && urgent,
        now,
        sizes: Array.from({ length: pieceCount(t.size) }, (_, i) =>
          pieceSize(t.size, i),
        ),
        hostRateBps:
          seek && urgent
            ? Math.max(0, budgets.budgetBps - this.budget.fixedBps())
            : allocation.hostBps,
        edgeTimes: this.edgeTimes,
        edge: (from, to) => {
          if (
            !this.pairs.direct(from, to) ||
            !this.integrity.allowed(from, to, now)
          )
            return;
          const cap = this.budget.capacity(from);
          const children = audience.filter((member) =>
            this.pairs.direct(from, member.id),
          ).length;
          return {
            rateBps: cap / Math.max(1, children),
            signalingMs: DEFAULT_SIGNAL_MS,
          };
        },
      });
      const tasks = assignmentRuns(
        scheduled.assignments,
        urgent ? 1500 : 3000,
      ).map(async (run) => {
        const out = sourceLists.get(run.to);
        const receiver = offers.get(run.to)?.session;
        if (!out || !receiver) return;
        const basic = { from: run.from, track: t.track, pieces: run.pieces };
        if (run.from === "host") {
          out.push({ ...basic, from: "host" });
          return;
        }
        const grant = await this.issue(segment, t.track, run, receiver);
        out.push(
          grant
            ? {
                ...basic,
                grantId: grant.id,
                expiresAt: grant.expiresAt,
                firstAt: grant.firstAt,
                edgeRateBps: grant.rateBps,
              }
            : { ...basic, from: "host" },
        );
      });
      const direct = new Set(
        scheduled.assignments.filter((a) => a.from === "host").map((a) => a.to),
      );
      if (direct.size > 0) {
        if (this.directs.size > 1024) this.directs.clear();
        this.directs.set(seats, (this.directs.get(seats) ?? 0) + direct.size);
      }
      for (const { to, piece } of scheduled.missing)
        sourceLists
          .get(to)
          ?.push({ from: "host", track: t.track, pieces: [piece, piece + 1] });
      await Promise.all(tasks);
    }
    for (const [id, { session: receiver, segment: info }] of offers) {
      if (
        receiver.currentSource?.config !== info.config ||
        !this.roster.has(id)
      )
        continue;
      const sources = mergeHostRanges(sourceLists.get(id)!);
      const message = { ...info, sources };
      if (this.networkOn)
        this.assignments.set(`${id}:${info.config}:${info.index}`, {
          session: receiver,
          segment: message,
        });
      receiver.sendSwarm(this.networkOn ? message : info);
    }
  }

  private async issue(
    segment: Segment,
    track: TrackId,
    run: {
      from: string;
      to: string;
      pieces: [number, number];
      start: number;
      end: number;
      rateBps: number;
    },
    receiver: HostPeerSession,
  ) {
    const source = this.roster.get(run.from);
    if (!source || !this.pairs.direct(run.from, run.to)) return;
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

  private pruneGrants() {
    const now = this.env.now();
    for (const grant of this.grants.values())
      if (
        !this.pairs.direct(grant.from, grant.to) ||
        !this.integrity.allowed(grant.from, grant.to, now)
      )
        this.revoke(grant, true);
  }

  private revoke(grant: Grant, replace: boolean) {
    if (grant.revoked) return;
    grant.revoked = true;
    grant.ack(false);
    this.roster
      .get(grant.from)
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

  private async startAudit(peer: string) {
    const source = this.roster.get(peer);
    if (source) await this.audits.start(peer, source, this.haves.get(peer));
  }

  auditData(session: HostPeerSession, data: unknown, chunk: number) {
    if (this.networkOn && session.canSwarm)
      this.audits.data(session, data, chunk);
  }
}
