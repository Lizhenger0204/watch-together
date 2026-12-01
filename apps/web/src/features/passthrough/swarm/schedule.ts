export type SwarmAudience = {
  id: string;
  uploadBps: number;
  deadline: number;
  hasPiece: (piece: number) => boolean;
};

export type SwarmEdge = { rateBps: number; signalingMs: number };

export type ScheduledPiece = {
  from: string;
  to: string;
  piece: number;
  start: number;
  end: number;
  rateBps: number;
};

type Arrival = { id: string; at: number; hops: number };

/**
 * 為一軌的片段逐塊建立無環指派。edgeTimes 由連續片段共用，同一條邊上的時段不會重疊。
 */
export function schedulePieces(input: {
  audience: readonly SwarmAudience[];
  roots: readonly string[];
  /** 跳轉時可傳入多個起點，小塊順序在起點間輪替。 */
  rotateRoots?: boolean;
  sizes: readonly number[];
  now: number;
  hostRateBps: number;
  /** 單一收看者跨所有來源的總接收速率上限（這段的 `f × b_k`，附錄 D §4）。 */
  maxReceiveBps?: number | ((id: string) => number);
  edge: (from: string, to: string) => SwarmEdge | undefined;
  edgeTimes: Map<string, number>;
  /** 每位收看者的下一個可接收時刻（與 edgeTimes 一樣跨片段共用，避免多來源重疊超速）。 */
  recvTimes?: Map<string, number>;
}) {
  const { audience, roots, sizes, now, edge, edgeTimes, recvTimes } = input;
  const maxReceive = (id: string) => {
    const cap =
      typeof input.maxReceiveBps === "function"
        ? input.maxReceiveBps(id)
        : input.maxReceiveBps;
    return cap && cap > 0 ? cap : Infinity;
  };
  const assignments: ScheduledPiece[] = [];
  const missing: { to: string; piece: number }[] = [];
  const key = (from: string, to: string) => `${from}:${to}`;

  for (const [piece, size] of sizes.entries()) {
    const arrivals = new Map<string, Arrival>();
    const remaining = new Map<string, SwarmAudience>();
    for (const viewer of audience) {
      if (viewer.hasPiece(piece))
        arrivals.set(viewer.id, { id: viewer.id, at: now, hops: 0 });
      else remaining.set(viewer.id, viewer);
    }
    const offer = (
      from: Arrival,
      viewer: SwarmAudience,
      connection: SwarmEdge,
    ): ScheduledPiece | undefined => {
      const rateBps = Math.min(connection.rateBps, maxReceive(viewer.id));
      if (!(rateBps > 0)) return;
      const start = Math.max(
        now + connection.signalingMs,
        from.at,
        edgeTimes.get(key(from.id, viewer.id)) ?? now,
        recvTimes?.get(viewer.id) ?? now,
      );
      const end = start + (size * 8000) / rateBps;
      if (end > viewer.deadline) return;
      return {
        from: from.id,
        to: viewer.id,
        piece,
        start,
        end,
        rateBps,
      };
    };
    const deliver = (assignment: ScheduledPiece, hops: number) => {
      edgeTimes.set(key(assignment.from, assignment.to), assignment.end);
      recvTimes?.set(assignment.to, assignment.end);
      assignments.push(assignment);
      arrivals.set(assignment.to, {
        id: assignment.to,
        at: assignment.end,
        hops,
      });
      remaining.delete(assignment.to);
    };
    const direct =
      input.rotateRoots && roots.length > 0
        ? [roots[piece % roots.length]!]
        : roots;
    const host = { id: "host", at: now, hops: 0 };
    for (const id of direct) {
      const viewer = remaining.get(id);
      if (!viewer) continue;
      const assignment = offer(host, viewer, {
        rateBps: input.hostRateBps / direct.length,
        signalingMs: 0,
      });
      if (assignment) deliver(assignment, 1);
    }
    for (let hops = 0; hops <= 2; hops++) {
      const parents = [...arrivals.values()].filter((p) => p.hops === hops);
      for (const viewer of remaining.values()) {
        let best: ScheduledPiece | undefined;
        for (const parent of parents) {
          const connection = edge(parent.id, viewer.id);
          if (!connection) continue;
          const candidate = offer(parent, viewer, connection);
          if (candidate && (!best || candidate.end < best.end))
            best = candidate;
        }
        if (best) deliver(best, hops + 1);
      }
    }
    for (const to of remaining.keys()) missing.push({ to, piece });
  }
  return { assignments, missing };
}

export type AssignmentRun = Omit<ScheduledPiece, "piece" | "end"> & {
  pieces: [number, number];
  end: number;
};

/** 塊之間超過逾時上限時用新的 firstAt，避免把按計畫等待當成卡住。 */
export function assignmentRuns(
  assignments: readonly ScheduledPiece[],
  idleMs: number,
): AssignmentRun[] {
  const runs: AssignmentRun[] = [];
  const edge = new Map<string, AssignmentRun>();
  for (const assignment of assignments) {
    const { from, to, piece, start, end, rateBps } = assignment;
    const key = `${from}:${to}`;
    const prior = edge.get(key);
    if (
      prior?.pieces[1] === piece &&
      start - prior.end <= idleMs &&
      prior.rateBps === rateBps
    ) {
      prior.pieces[1]++;
      prior.end = end;
      continue;
    }
    const run: AssignmentRun = {
      from,
      to,
      pieces: [piece, piece + 1],
      start,
      end,
      rateBps,
    };
    runs.push(run);
    edge.set(key, run);
  }
  return runs;
}
