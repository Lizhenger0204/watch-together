import { MiB, pieceCount, pieceSize } from "../protocol/constants";
import type { TrackId } from "../request/plan";

const PIN_MS = 10_000;
const SWARM_CACHE_BYTES = 96 * MiB;

export type PieceAddress = {
  config: number;
  index: number;
  track: TrackId;
  piece: number;
};

type CachedTrack = {
  size: number;
  pieces: Map<number, Uint8Array<ArrayBuffer>>;
};
type CachedSegment = {
  tracks: Map<TrackId, CachedTrack>;
  pinUntil: number;
  start: number;
  end: number;
};

/** 快取只接受收看端已驗證的塊，供轉送及抽查使用。 */
export class SwarmCache {
  private pieces = new Map<number, CachedSegment>();
  private config = -1;
  private used = 0;

  constructor(private readonly capacity = SWARM_CACHE_BYTES) {}

  reset(config: number) {
    this.config = config;
    this.used = 0;
    this.pieces.clear();
  }

  retainVerified(
    address: PieceAddress,
    data: Uint8Array<ArrayBuffer>,
    size: number,
    start: number,
    end: number,
    now: number,
  ): boolean {
    if (
      address.config !== this.config ||
      pieceSize(size, address.piece) !== data.byteLength
    )
      return false;
    const existing = this.pieces.get(address.index);
    const existingTrack = existing?.tracks.get(address.track);
    if (existingTrack?.pieces.has(address.piece))
      return existingTrack.size === size;
    if (existingTrack && existingTrack.size !== size) return false;
    for (const [index, segment] of this.pieces) {
      if (this.used + data.byteLength <= this.capacity) break;
      if (index !== address.index && segment.pinUntil <= now) this.evict(index);
    }
    if (this.used + data.byteLength > this.capacity) return false;
    const segment = existing ?? {
      tracks: new Map<TrackId, CachedTrack>(),
      pinUntil: 0,
      start,
      end,
    };
    const track = existingTrack ?? {
      size,
      pieces: new Map<number, Uint8Array<ArrayBuffer>>(),
    };
    track.pieces.set(address.piece, data);
    segment.tracks.set(address.track, track);
    this.pieces.set(address.index, segment);
    this.used += data.byteLength;
    return true;
  }

  get(address: PieceAddress): Uint8Array<ArrayBuffer> | undefined {
    if (address.config !== this.config) return;
    return this.pieces
      .get(address.index)
      ?.tracks.get(address.track)
      ?.pieces.get(address.piece);
  }

  expire(from: number, to: number, now: number) {
    for (const [index, segment] of this.pieces)
      if (segment.pinUntil <= now && (segment.end < from || segment.start > to))
        this.evict(index);
  }

  /** 僅回報整個時段已齊的範圍。回報後至少在快取保留十秒。 */
  have(
    tracks: (index: number) => readonly TrackId[],
    now: number,
  ): [number, number][] {
    const ranges: [number, number][] = [];
    for (const i of [...this.pieces.keys()].sort((a, b) => a - b)) {
      const segment = this.pieces.get(i)!;
      const expected = tracks(i);
      if (
        expected.length === 0 ||
        !expected.every((t) => {
          const track = segment.tracks.get(t);
          return track && track.pieces.size === pieceCount(track.size);
        })
      )
        continue;
      const tail = ranges.at(-1);
      if (tail?.[1] === i) tail[1]++;
      else if (ranges.length < 16) ranges.push([i, i + 1]);
      else break;
      segment.pinUntil = now + PIN_MS;
    }
    return ranges;
  }

  private evict(index: number) {
    const segment = this.pieces.get(index)!;
    for (const track of segment.tracks.values())
      for (const data of track.pieces.values()) this.used -= data.byteLength;
    this.pieces.delete(index);
  }
}
