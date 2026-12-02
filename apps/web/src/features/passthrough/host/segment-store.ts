/**
 * 房主端的片段快取：依片段表封裝並算小塊 SHA-256（附錄 F §3）。第一層的封裝是確定的，
 * 同一段重算位元組相同，所以快取滿了丟掉也沒關係。
 */
import { initSegment } from "../fmp4/init";
import { PIECE_BYTES } from "../protocol/constants";
import { packageSlice, pieceHashes } from "../segment/package";
import type { SourceModel, SourceTrack } from "./source-model";

/** 房主協定 session 用的片段來源（原片 `SegmentStore` 或第二層 `TranscodeStore`）。 */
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

export class SegmentStore {
  private cache = new Map<string, Promise<PackagedSegment>>();
  private cachedBytes = new Map<string, number>();
  private total = 0;

  constructor(private readonly model: SourceModel) {}

  tracks(): (0 | 1)[] {
    return this.model.audio ? [0, 1] : [0];
  }

  private track(track: 0 | 1): SourceTrack {
    const t = track === 0 ? this.model.video : this.model.audio;
    if (!t) throw new RangeError("沒有這一軌");
    return t;
  }

  /** 公布的片段大小（封裝後）；該時段沒有 sample 時為 0。 */
  size(track: 0 | 1, index: number): number {
    const slices = track === 0 ? this.model.plan.video : this.model.plan.audio;
    return slices?.[index]?.bytes ?? 0;
  }

  init(track: 0 | 1): Promise<PackagedSegment> {
    return this.cached(`i${track}`, async () => {
      const t = this.track(track);
      const bytes = initSegment(t.entry, t.timescale);
      return { bytes, pieces: await pieceHashes(bytes, PIECE_BYTES) };
    });
  }

  segment(track: 0 | 1, index: number): Promise<PackagedSegment> {
    return this.cached(`s${track}:${index}`, async () => {
      const t = this.track(track);
      const slices =
        track === 0 ? this.model.plan.video : this.model.plan.audio;
      const slice = slices?.[index];
      if (!slice || slice.count === 0) throw new RangeError("這個時段沒有資料");
      let data: Uint8Array[] | null = null;
      const bytes = await packageSlice(
        index,
        slice,
        t.samples,
        t.timescale,
        this.model.timeline.offset,
        async (i) => {
          data ??= await t.readSlice(slice.first, slice.count);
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
      if (key.startsWith("i")) continue;
      const size = this.cachedBytes.get(key);
      if (size === undefined) continue;
      this.cache.delete(key);
      this.cachedBytes.delete(key);
      this.total -= size;
    }
  }
}
