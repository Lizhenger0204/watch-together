/**
 * 收看端一個 epoch 的資料狀態（附錄 F §2、§3）：請求、組裝、雜湊驗證、依序附加與記帳。
 * 純邏輯；送訊息、附加與計時由呼叫端注入。
 */
import {
  MiB,
  MAX_REQUESTS_PER_SOURCE,
  PIECE_BYTES,
  pieceCount,
  pieceSize,
  RECEIVE_LIMIT_BYTES,
} from "../protocol/constants";
import type { FrameHeader, FrameTarget } from "../protocol/frame";
import {
  overlaps,
  planRequests,
  type MediaRange,
  REQUEST_TIMEOUT_MS,
  type SegmentHolding,
  type TrackId,
} from "../request/plan";
import { MAX_CHANNEL_RATE_BPS, paceMode, slotBitrate } from "../budget/pace";
import type { SegRow } from "../segment/segtable";
import { bufferedTrackBytes, requiredBytes } from "./receiver-buffer";

export interface SegInfo {
  size: number;
  pieces: string[];
}

interface Pending {
  reqId: number;
  track: TrackId;
  index: number | null;
  pieces: [number, number];
  got: Set<number>;
  reserved: number;
  urgent: boolean;
  sentAt: number;
  lastAt: number | null;
  source?: RequestSource;
}

export type RequestSource = {
  from: string;
  pieces: [number, number];
  grantId?: number;
  firstAt?: number;
  edgeRateBps?: number;
};

export interface ReceiverEnv {
  now(): number;
  /**
   * 送出串流的平均位元率（時段局部位元率 `b_k` 的後備）。設定時啟用跨來源閘門（附錄 D §4）：
   * 房主在送時不向鄰居要、鄰居在送時不向房主要，鄰居各邊配額合計 ≤ 雙水位的上限
   * （超前量低於下限時 100 Mbps，否則 `b_k`）。
   */
  mediaBps?: number;
  sendReq(req: {
    reqId: number;
    index: number | null;
    track: TrackId;
    pieces: [number, number];
    source?: RequestSource;
  }): void;
  sendCancel(reqId: number, source?: RequestSource, drain?: boolean): void;
  willDrain?(): boolean;
  closeData?(from: string): void;
  routes?(track: TrackId, index: number): readonly RequestSource[] | null;
  sourceCount?(): number;
  replaceSource?(input: {
    index: number;
    track: TrackId;
    source: RequestSource;
    reason: "timeout" | "nack" | "closed" | "hash";
    urgent: boolean;
    piece?: number;
  }): void;
  verified?(
    track: TrackId,
    index: number,
    piece: number,
    data: Uint8Array<ArrayBuffer>,
    size: number,
  ): void;
  verify(data: Uint8Array<ArrayBuffer>, sha256: string): Promise<boolean>;
  append(
    track: TrackId,
    index: number | null,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
}

export class EpochReceiver {
  private pending = new Map<number, Pending>();
  private draining = new Map<number, { from: string; deadline: number }>();
  private edgeRates = new Map<string, number>();
  private mode: ReturnType<typeof paceMode> = "fill";
  need: (MediaRange & { initBytes: number }) | null = null;
  private sourceActive = new Map<string, number>();
  private buffers = new Map<string, Uint8Array<ArrayBuffer>>();
  private gotPieces = new Map<string, Set<number>>();
  private holdings = new Map<string, SegmentHolding>();
  private initDone = new Map<TrackId, boolean>();
  private appending = new Map<TrackId, boolean>();
  readonly nextToAppend: Record<TrackId, number>;
  reservedBytes = 0;
  receivedBytes = 0;
  appendedBytes = 0;
  /** 收齊但還沒附加的位元組。 */
  waitingBytes = 0;
  lastAppended: Record<TrackId, number> = { 0: -1, 1: -1 };
  failed: string | null = null;

  constructor(
    readonly epoch: number,
    readonly entry: number,
    readonly until: number,
    private readonly tracks: readonly TrackId[],
    private readonly rows: readonly SegRow[],
    private readonly segs: ReadonlyMap<number, Map<TrackId, SegInfo>>,
    private readonly init: ReadonlyMap<TrackId, SegInfo>,
    initAppended: boolean,
    private readonly env: ReceiverEnv,
    private nextReqId: () => number,
  ) {
    this.nextToAppend = { 0: entry, 1: entry };
    for (const t of tracks) this.initDone.set(t, initAppended);
  }

  private key(track: TrackId, index: number | null) {
    return `${track}:${index ?? "i"}`;
  }

  private info(track: TrackId, index: number | null): SegInfo | undefined {
    return index === null
      ? this.init.get(track)
      : this.segs.get(index)?.get(track);
  }

  holding(track: TrackId, index: number): SegmentHolding {
    if (!this.info(track, index)) return "requested"; // 還沒公布大小，不能要
    return this.holdings.get(this.key(track, index)) ?? "none";
  }

  /** 該時段該軌的大小；還沒公布時當成 0（不會被要）。 */
  size(track: TrackId, index: number): number {
    return this.info(track, index)?.size ?? 0;
  }

  /** 每一軌都已附加到最後一段（F §2「片尾」）。 */
  get reachedEnd(): boolean {
    return this.tracks.every((t) => {
      for (let k = this.rows.length - 1; k >= this.entry; k--) {
        const info = this.segs.get(k)?.get(t);
        if (info === undefined && this.segs.get(k)) continue; // 這段沒有這一軌
        return this.lastAppended[t] >= k;
      }
      return true;
    });
  }

  get inFlight() {
    return this.pending.size;
  }

  get nextUnappendedTime(): number {
    return Math.min(
      ...this.tracks.map(
        (t) => this.rows[this.nextToAppend[t]]?.[0] ?? Infinity,
      ),
    );
  }

  /** 等待開始時，各軌到房主位置之前的前綴都已有資料或請求。 */
  canAppendBefore(expected: number): boolean {
    if (expected < (this.rows[this.entry]?.[0] ?? Infinity)) return false;
    return this.tracks.every((track) => {
      for (
        let i = this.nextToAppend[track];
        i < this.rows.length && this.rows[i]![0] < expected;
        i++
      ) {
        const segment = this.segs.get(i);
        if (
          !segment ||
          (segment.has(track) && this.holding(track, i) === "none")
        )
          return false;
      }
      return true;
    });
  }

  requiredBytes(range: MediaRange): number | undefined {
    return requiredBytes(this.rows, this.tracks, range, (track, index) =>
      this.segs.has(index) ? this.size(track, index) : undefined,
    );
  }

  aheadBytes(from: number, buffered: (track: TrackId) => [number, number][]) {
    return this.tracks.reduce<number>(
      (bytes, track) =>
        bytes +
        bufferedTrackBytes(
          this.rows,
          buffered(track),
          from,
          this.entry,
          this.lastAppended[track],
          (i) => this.size(track, i),
        ),
      0,
    );
  }

  updateEdgeRates(edges: readonly { from: string; edgeRateBps: number }[]) {
    for (const edge of edges) this.edgeRates.set(edge.from, edge.edgeRateBps);
  }

  drained(reqId: number, from: string) {
    if (this.draining.get(reqId)?.from === from) this.draining.delete(reqId);
  }

  plan(input: {
    aheadBytes: number;
    aheadSeconds?: number;
    needed?: MediaRange | null;
    lead: { from: number; seconds: number; bytes: number };
    urgent: { from: number; to: number } | null;
  }) {
    if (this.failed) return;
    const initPending = {
      0: { bytes: 0, requested: false },
      1: { bytes: 0, requested: false },
    };
    for (const t of this.tracks) {
      if (this.initDone.get(t)) continue;
      const info = this.init.get(t);
      if (!info) continue;
      initPending[t] = {
        bytes: info.size,
        requested: this.holdings.has(this.key(t, null)),
      };
    }
    this.mode = paceMode(
      input.aheadSeconds,
      this.env.mediaBps ?? 0,
      input.lead.bytes,
    );
    const paused = this.mode === "pause";
    const needed = input.needed;
    this.need =
      needed && needed.to > needed.from
        ? { ...needed, initBytes: initPending[0].bytes + initPending[1].bytes }
        : null;
    if (paused && !this.need) return;
    if (paused && this.need) {
      for (const p of this.pending.values())
        if (p.index !== null && !overlaps(this.rows[p.index], this.need))
          this.drop(p, true);
    }
    const planned = planRequests({
      rows: this.rows,
      tracks: this.tracks,
      size: (t, i) => this.size(t, i),
      holding: (t, i) => this.holding(t, i),
      initPending,
      nextToAppend: this.nextToAppend,
      entryIndex: this.entry,
      reservedBytes: this.reservedBytes,
      receivedUnappendedBytes: this.waitingBytes,
      aheadBytes: input.aheadBytes,
      lead: input.lead,
      urgent: paused ? this.need : input.urgent,
      paused,
      inFlight: this.pending.size,
      maxInFlight: this.env.sourceCount
        ? MAX_REQUESTS_PER_SOURCE * this.env.sourceCount()
        : undefined,
    });
    for (const p of planned) {
      const info = this.info(p.track, p.index);
      if (!info) continue;
      const routes =
        p.index === null ? null : this.env.routes?.(p.track, p.index);
      if (routes) {
        const got = this.gotPieces.get(this.key(p.track, p.index));
        let deferred = false;
        for (const source of routes) {
          for (const pieces of missingRanges(source.pieces, got))
            if (!this.request(p, info, pieces, source)) deferred = true;
        }
        if (deferred) break;
      } else {
        if (!this.request(p, info, [0, pieceCount(info.size)])) break;
      }
    }
  }

  localBitrate(index: number | null, fallback: number) {
    const sizes: number[] = [];
    for (const [track, info] of index === null
      ? []
      : (this.segs.get(index) ?? []))
      sizes[track] = info.size;
    return slotBitrate(
      index === null ? undefined : this.rows[index],
      sizes,
      fallback,
    );
  }

  /** 新來源能不能和已在送的其他來源同時在途（附錄 D §4；同一來源本來就逐塊送）。 */
  private admits(from: string, index: number | null, source?: RequestSource) {
    const media = this.env.mediaBps;
    if (!(media && media > 0)) return true;
    // 原來源排空前仍可能送出已開始的小塊，暫緩其他來源。
    for (const draining of this.draining.values())
      if (draining.from !== from) return false;
    const rates = new Map<string, number>();
    const cap = (peer: string, grant?: number) =>
      Math.min(grant ?? Infinity, this.edgeRates.get(peer) ?? Infinity);
    if (from !== "host") rates.set(from, cap(from, source?.edgeRateBps));
    let local = this.localBitrate(index, media);
    for (const p of this.pending.values()) {
      const src = p.source?.from ?? "host";
      if (src === "host" || from === "host") {
        if (src !== from) return false;
        continue;
      }
      rates.set(
        src,
        Math.max(rates.get(src) ?? 0, cap(src, p.source?.edgeRateBps)),
      );
      local = Math.min(local, this.localBitrate(p.index, media));
    }
    if (rates.size === 0) return true;
    let total = 0;
    for (const rate of rates.values()) total += rate;
    const limit =
      this.mode === "fill"
        ? MAX_CHANNEL_RATE_BPS
        : Math.min(local, MAX_CHANNEL_RATE_BPS);
    return total <= limit + Number.EPSILON * limit;
  }

  private request(
    request: Pick<Pending, "track" | "index" | "urgent">,
    info: SegInfo,
    pieces: [number, number],
    source?: RequestSource,
  ): boolean {
    const from = source?.from ?? "host";
    const count = [...this.pending.values()].filter(
      (p) => (p.source?.from ?? "host") === from,
    ).length;
    if (count >= MAX_REQUESTS_PER_SOURCE) return false;
    if (!this.admits(from, request.index, source)) return false;
    let bytes = 0;
    for (let i = pieces[0]; i < pieces[1]; i++)
      bytes += pieceSize(info.size, i);
    const reqId = this.nextReqId();
    const p = { ...request, reqId, source, pieces };
    this.pending.set(reqId, {
      ...p,
      got: new Set(),
      reserved: bytes,
      sentAt: Math.max(this.env.now(), source?.firstAt ?? -Infinity),
      lastAt: null,
    });
    this.holdings.set(this.key(p.track, p.index), "requested");
    this.reservedBytes += bytes;
    this.env.sendReq({
      reqId,
      index: p.index,
      track: p.track,
      pieces,
      ...(source ? { source } : {}),
    });
    return true;
  }

  /** 收到任何有效幀（未滿一塊的 partial 或整塊）時更新該請求與來源的活躍時間。 */
  progress(reqId: number) {
    const p = this.pending.get(reqId);
    if (!p) return;
    const now = this.env.now();
    p.lastAt = now;
    this.sourceActive.set(p.source?.from ?? "host", now);
  }

  /** 逾時（附錄 F §2）：取消並重新要，向房主補急件或回報預讀改派。 */
  checkTimeouts() {
    const now = this.env.now();
    for (const drain of this.draining.values()) {
      if (now > drain.deadline) {
        drain.deadline = Infinity;
        this.env.closeData?.(drain.from);
      }
    }
    for (const p of [...this.pending.values()]) {
      const limits = p.urgent
        ? REQUEST_TIMEOUT_MS.urgent
        : REQUEST_TIMEOUT_MS.prefetch;
      const from = p.source?.from ?? "host";
      // 同一條資料頻道一次只送一塊：來源若正持續送另一筆請求，排隊中的請求不算首字逾時。
      const active = this.sourceActive.get(from) ?? -Infinity;
      const idle =
        p.lastAt === null
          ? now - Math.max(p.sentAt, active) > limits.firstByte
          : now - p.lastAt > limits.stall;
      if (idle) this.retry(p, true, "timeout");
    }
  }

  /** 房主回 `nack`：取消並稍後重要。 */
  nack(reqId: number) {
    const p = this.pending.get(reqId);
    if (p) this.retry(p, false, "nack");
  }

  closeSource(from: string) {
    for (const [id, drain] of this.draining)
      if (drain.from === from) this.draining.delete(id);
    this.retireSource(from, false);
  }

  retireSource(from: string, notify = true) {
    for (const p of this.pending.values())
      if ((p.source?.from ?? "host") === from) this.retry(p, notify, "closed");
  }

  private retry(
    p: Pending,
    notify: boolean,
    reason: "timeout" | "nack" | "closed" | "hash",
    piece?: number,
  ) {
    this.drop(p, notify);
    if (p.index !== null && p.source && p.source.from !== "host")
      this.env.replaceSource?.({
        index: p.index,
        track: p.track,
        source: p.source,
        reason,
        urgent: p.urgent,
        piece,
      });
  }

  private drop(p: Pending, notify: boolean) {
    this.pending.delete(p.reqId);
    this.reservedBytes -= p.reserved;
    // 已收到的小塊保留；沒收齊就讓它重新被要。
    const key = this.key(p.track, p.index);
    if (
      this.holdings.get(key) === "requested" &&
      ![...this.pending.values()].some(
        (req) => this.key(req.track, req.index) === key,
      )
    )
      this.holdings.delete(key);
    if (notify) {
      const drain = !!this.env.willDrain?.();
      if (drain)
        this.draining.set(p.reqId, {
          from: p.source?.from ?? "host",
          deadline: this.env.now() + REQUEST_TIMEOUT_MS.prefetch.stall,
        });
      this.env.sendCancel(p.reqId, p.source, drain);
    }
  }

  cancelAll() {
    for (const p of [...this.pending.values()]) this.drop(p, true);
  }

  cancelPrefetch() {
    for (const p of [...this.pending.values()])
      if (!p.urgent) this.drop(p, true);
  }

  /** 組裝器用：這一則屬於哪個請求。 */
  target(
    header: FrameHeader,
    isKnownReqId: (reqId: number) => boolean,
    from = "host",
  ): FrameTarget {
    const p = this.pending.get(header.reqId);
    if (!p)
      return isKnownReqId(header.reqId)
        ? { status: "stale" }
        : { status: "violation", reason: "req-unknown" };
    const index = header.kind === 1 ? null : header.index;
    if (
      header.track !== p.track ||
      (p.source?.from ?? "host") !== from ||
      index !== p.index ||
      header.piece < p.pieces[0] ||
      header.piece >= p.pieces[1]
    )
      return { status: "violation", reason: "req-mismatch" };
    const info = this.info(p.track, p.index)!;
    return { status: "active", pieceSize: pieceSize(info.size, header.piece) };
  }

  /** 收齊一塊：驗證、記帳、整段收齊就依序附加。 */
  async piece(header: FrameHeader, data: Uint8Array<ArrayBuffer>) {
    const p = this.pending.get(header.reqId);
    if (!p) return;
    this.progress(header.reqId);
    const info = this.info(p.track, p.index)!;
    const verified = await this.env.verify(data, info.pieces[header.piece]!);
    if (!this.pending.has(p.reqId)) return;
    if (!verified) {
      if (p.source && p.source.from !== "host")
        this.retry(p, true, "hash", header.piece);
      else this.failed = "hash";
      return;
    }
    if (!p.got.has(header.piece)) {
      p.got.add(header.piece);
      p.reserved -= data.byteLength;
      this.reservedBytes -= data.byteLength;
    }
    const key = this.key(p.track, p.index);
    let buffer = this.buffers.get(key);
    if (!buffer) {
      buffer = new Uint8Array(info.size);
      this.buffers.set(key, buffer);
    }
    const got = this.gotPieces.get(key) ?? new Set<number>();
    if (!got.has(header.piece)) {
      if (p.index !== null)
        this.env.verified?.(p.track, p.index, header.piece, data, info.size);
      buffer.set(data, header.piece * PIECE_BYTES);
      got.add(header.piece);
      this.receivedBytes += data.byteLength;
      this.waitingBytes += data.byteLength;
    }
    this.gotPieces.set(key, got);
    if (p.reserved === 0) this.drop(p, false);
    if (got.size < pieceCount(info.size)) return;
    for (const pending of this.pending.values())
      if (pending.index === p.index && pending.track === p.track)
        this.drop(pending, true);
    this.holdings.set(key, "received");
    await this.drain(p.track);
  }

  /** 依序附加（同一 epoch 每一軌依 index 順序；INIT 最先）。 */
  private async drain(track: TrackId) {
    if (this.appending.get(track)) return;
    this.appending.set(track, true);
    try {
      if (!this.initDone.get(track)) {
        const key = this.key(track, null);
        if (this.holdings.get(key) !== "received") return;
        await this.appendKey(track, null, key);
        this.initDone.set(track, true);
      }
      for (;;) {
        const index = this.nextToAppend[track];
        if (index >= this.rows.length) return;
        if (!this.segs.get(index)) return;
        if (!this.segs.get(index)!.get(track)) {
          this.nextToAppend[track]++; // 這個時段沒有這一軌
          continue;
        }
        const key = this.key(track, index);
        if (this.holdings.get(key) !== "received") return;
        await this.appendKey(track, index, key);
        this.lastAppended[track] = index;
        this.nextToAppend[track]++;
      }
    } finally {
      this.appending.set(track, false);
    }
  }

  private async appendKey(track: TrackId, index: number | null, key: string) {
    const bytes = this.buffers.get(key)!;
    await this.env.append(track, index, bytes);
    this.buffers.delete(key);
    this.waitingBytes -= bytes.byteLength;
    this.appendedBytes += bytes.byteLength;
    this.holdings.set(key, "appended");
  }

  /** 檢查硬上限（附錄 F §2）。 */
  overLimit(assemblingBytes: number) {
    return (
      this.reservedBytes + this.waitingBytes + assemblingBytes >
      RECEIVE_LIMIT_BYTES + 2 * MiB
    );
  }
}

function missingRanges(pieces: [number, number], got?: Set<number>) {
  const ranges: [number, number][] = [];
  for (let i = pieces[0]; i < pieces[1]; i++) {
    if (got?.has(i)) continue;
    const last = ranges.at(-1);
    if (last?.[1] === i) last[1]++;
    else ranges.push([i, i + 1]);
  }
  return ranges;
}
