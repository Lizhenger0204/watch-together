/**
 * 房主端的片段快取：依片段表封裝並算小塊 SHA-256（附錄 F §3）。第一層的封裝是確定的，
 * 同一段重算位元組相同，所以快取滿了丟掉也沒關係。
 */
import { initSegment } from "../fmp4/init";
import { PIECE_BYTES } from "../protocol/constants";
import { packageSlice, pieceHashes } from "../segment/package";
import type { SourceModel, SourceTrack } from "./source-model";

import type { TrackSlice } from "../segment/segtable";

/** 房主協定 session 用的片段來源（第二層 `TranscodeStore`）。 */
export interface PeerStore {
  tracks(): (0 | 1)[];
  size(track: 0 | 1, index: number): number;
  init(track: 0 | 1): Promise<PackagedSegment>;
  /** `prefetch`：公布前的預轉，可以排在實際請求之後（第二層）。 */
  segment(
    track: 0 | 1,
    index: number,
    opts?: { prefetch?: boolean },
  ): Promise<PackagedSegment>;
  /** 已公布的段拿不回原本的位元組時處理（第二層開新 config），回傳 true = 已處理。 */
  lost?(track: 0 | 1, index: number): boolean;
  /** 收看端的新位置（定位、跳轉）：之後的預轉從這裡往後排（第二層）。 */
  focus?(index: number): void;
}

export interface PackagedSegment {
  bytes: Uint8Array<ArrayBuffer>;
  pieces: string[];
}

const CACHE_BYTES = 128 * 1024 * 1024;

export class TrackSegmentStore {
  private cache = new Map<string, Promise<PackagedSegment>>();
  private cachedBytes = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly track: SourceTrack,
    private readonly slices: readonly TrackSlice[],
    private readonly offset: number,
  ) {}

  size(index: number): number {
    return this.slices[index]?.bytes ?? 0;
  }

  init(): Promise<PackagedSegment> {
    return this.cached("init", async () => {
      const bytes = initSegment(this.track.entry, this.track.timescale);
      return { bytes, pieces: await pieceHashes(bytes, PIECE_BYTES) };
    });
  }

  segment(index: number): Promise<PackagedSegment> {
    return this.cached(String(index), async () => {
      const slice = this.slices[index];
      if (!slice || slice.count === 0) throw new RangeError("這個時段沒有資料");
      const { track, offset } = this;
      let data: Uint8Array[] | undefined;
      const bytes = await packageSlice(
        index,
        slice,
        track.samples,
        track.timescale,
        offset,
        async (i) => {
          data ??= await track.readSlice(slice.first, slice.count);
          return data[i - slice.first]!;
        },
      );
      return { bytes, pieces: await pieceHashes(bytes, PIECE_BYTES) };
    });
  }

  private cached(
    key: string,
    make: () => Promise<PackagedSegment>,
  ): Promise<PackagedSegment> {
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const promise = make();
    this.cache.set(key, promise);
    promise.then(
      (s) => {
        if (this.cache.get(key) !== promise) return;
        this.cachedBytes.set(key, s.bytes.byteLength);
        this.total += s.bytes.byteLength;
        this.evict();
      },
      () => this.cache.delete(key),
    );
    return promise;
  }

  private evict() {
    for (const key of this.cache.keys()) {
      if (this.total <= CACHE_BYTES) break;
      if (key === "init") continue;
      const size = this.cachedBytes.get(key);
      if (size === undefined) continue;
      this.cache.delete(key);
      this.cachedBytes.delete(key);
      this.total -= size;
    }
  }
}

/** 第二層只沿用原音軌。影像片段一律由編碼器產生。 */
export function audioSegments(model: SourceModel) {
  return model.audio && model.plan.audio
    ? new TrackSegmentStore(
        model.audio,
        model.plan.audio,
        model.timeline.offset,
      )
    : null;
}
