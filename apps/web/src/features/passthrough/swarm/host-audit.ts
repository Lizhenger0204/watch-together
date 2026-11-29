import type { HostPeerSession } from "../host/peer-session";
import { PIECE_BYTES } from "../protocol/constants";
import { FrameKind, PieceAssembler } from "../protocol/frame";
import type { SourceAssignment } from "../protocol/swarm-messages";
import type { SwarmIntegrity } from "./integrity";

export type Have = { config: number; ranges: [number, number][]; at: number };

/** 房主抽查（附錄 D §5 第 3 點）：只有房主自己的位元組不符才是證據。 */
export class SwarmHostAudit {
  private assemblers = new WeakMap<HostPeerSession, PieceAssembler>();

  constructor(
    private readonly env: {
      integrity: SwarmIntegrity;
      now(): number;
      exclude(peer: string): void;
    },
  ) {}

  /** 挑 3 秒內 `have` 回報持有的一塊，送 `audit`。 */
  async start(peer: string, source: HostPeerSession, have: Have | undefined) {
    const config = source.currentSource;
    const index = have?.ranges.at(-1)?.[0];
    const now = this.env.now();
    if (
      !config ||
      !have ||
      index === undefined ||
      have.config !== config.config ||
      now - have.at >= 3000
    )
      return;
    const { bytes } = await config.store.segment(0, index);
    const audit = this.env.integrity.startAudit(
      peer,
      { config: config.config, index, track: 0, piece: 0 },
      bytes.subarray(0, PIECE_BYTES),
      now,
    );
    if (audit)
      source.sendSwarm({
        type: "audit",
        auditId: audit.id,
        config: audit.config,
        index,
        track: 0,
        piece: 0,
      });
  }

  /** 收看者在 `pt-data` 送回的抽查回覆（`kind = 3`）。 */
  data(session: HostPeerSession, data: unknown, chunk: number) {
    if (!(data instanceof ArrayBuffer)) return;
    const peer = session.link.memberId;
    const { integrity } = this.env;
    let assembler = this.assemblers.get(session);
    if (!assembler) {
      assembler = new PieceAssembler(chunk, (header) => {
        if (header.kind !== FrameKind.audit) return { status: "stale" };
        const audit = integrity.audit(
          header.reqId,
          peer,
          header,
          this.env.now(),
        );
        return audit
          ? { status: "active", pieceSize: audit.size }
          : { status: "stale" };
      });
      this.assemblers.set(session, assembler);
    }
    const result = assembler.push(data);
    if (result.type === "violation") this.assemblers.delete(session);
    if (result.type !== "piece") return;
    const outcome = integrity.complete(
      result.header.reqId,
      peer,
      result.header,
      result.data,
      this.env.now(),
    );
    if (outcome === "exclude") this.env.exclude(peer);
  }
}

/** 把同一軌房主負責的塊合併成連續區間（收看者來源的指派原樣保留）。 */
export function mergeHostRanges(
  sources: readonly SourceAssignment[],
): SourceAssignment[] {
  const out: SourceAssignment[] = sources.filter((s) => "grantId" in s);
  for (const track of [0, 1] as const) {
    const numbers = sources
      .filter((s) => s.from === "host" && s.track === track)
      .flatMap((s) =>
        Array.from(
          { length: s.pieces[1] - s.pieces[0] },
          (_, i) => s.pieces[0] + i,
        ),
      );
    let current: [number, number] | null = null;
    for (const piece of [...new Set(numbers)].sort((a, b) => a - b)) {
      if (current?.[1] === piece) current[1]++;
      else {
        current = [piece, piece + 1];
        out.push({ from: "host", track, pieces: current });
      }
    }
  }
  return out;
}
