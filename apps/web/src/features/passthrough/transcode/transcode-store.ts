/**
 * 第二層的片段倉庫（ADR 0007 D6、附錄 F §2）：影像來自 `SlotEncoder`，音訊沿用原片的段。
 * 介面與原片的 `SegmentStore` 相同，房主協定 session 不必分辨。
 *
 * - 轉碼不保證可重現：已公布的段被清出快取後若又被要，重新轉碼會得到不同位元組，所以要開新的
 *   config（`onRegenerate`），收看端在下一次定位時切換。
 * - 試轉 3 秒，低於 1.2 倍速不啟用；播放中連續 10 秒低於 1.1 倍速，回報 `onTooSlow`。
 */
import { initSegment } from "../fmp4/init";
import { mediaSegment, type MuxSample } from "../fmp4/segment";
import type { PackagedSegment, SegmentStore } from "../host/segment-store";
import type { SourceModel } from "../host/source-model";
import { PIECE_BYTES } from "../protocol/constants";
import { pieceHashes } from "../segment/package";
import {
  SlotEncoder,
  type EncodedSlot,
  type TranscodeTarget,
} from "./slot-encoder";

export const TRANSCODE = {
  timescale: 90_000,
  trialSeconds: 3,
  trialSpeed: 1.2,
  runSpeed: 1.1,
  slowWindowMs: 10_000,
  cacheBytes: 192 * 1024 * 1024,
} as const;

/** 轉碼輸出 → fMP4 樣本（沒有 B 幀：DTS = PTS；時長取相鄰差，最後一格補到時段終點）。 */
export function slotSamples(slot: EncodedSlot, slotEnd: number): MuxSample[] {
  const ts = TRANSCODE.timescale;
  const frames = [...slot.frames].sort((a, b) => a.timestamp - b.timestamp);
  const pts = frames.map((f) => Math.round((f.timestamp / 1e6) * ts));
  const end = Math.round(slotEnd * ts);
  return frames.map((f, i) => {
    const next =
      i + 1 < frames.length ? pts[i + 1]! : Math.max(end, pts[i]! + 1);
    return {
      dts: pts[i]!,
      pts: pts[i]!,
      duration: Math.max(1, next - pts[i]!),
      key: f.key,
      data: f.data,
    };
  });
}

export class TranscodeStore {
  private encoder: SlotEncoder;
  private cache = new Map<number, PackagedSegment>();
  private cachedBytes = 0;
  private announced = new Set<number>();
  private queue: Promise<unknown> = Promise.resolve();
  private initSegmentCache: PackagedSegment | null = null;
  /** 最近的（媒體秒數, 耗時毫秒, 完成時刻）。 */
  private history: { media: number; elapsed: number; at: number }[] = [];
  private slowSince: number | null = null;
  onRegenerate: (() => void) | null = null;
  onTooSlow: (() => void) | null = null;

  constructor(
    private readonly model: SourceModel,
    readonly target: TranscodeTarget,
    private readonly original: SegmentStore,
    private readonly now: () => number = () => performance.now(),
    encoder?: SlotEncoder,
  ) {
    this.encoder = encoder ?? new SlotEncoder(model, target);
  }

  get mime(): string | null {
    return this.encoder.config
      ? `video/mp4; codecs="${this.encoder.config.codec}"`
      : null;
  }

  tracks(): (0 | 1)[] {
    return this.original.tracks();
  }

  /** 影像：已轉好（公布過）的段才有大小；沒轉好時 0（不會被要）。 */
  size(track: 0 | 1, index: number): number {
    if (track === 1) return this.original.size(1, index);
    return this.cache.get(index)?.bytes.byteLength ?? 0;
  }

  /** 試轉（D6）：轉到至少 3 秒的媒體，回傳倍速。 */
  async trial(): Promise<number> {
    let media = 0;
    let elapsed = 0;
    for (
      let i = 0;
      i < this.model.plan.rows.length && media < TRANSCODE.trialSeconds;
      i++
    ) {
      const before = this.now();
      await this.segment(0, i);
      elapsed += this.now() - before;
      media += this.model.plan.rows[i]![1] - this.model.plan.rows[i]![0];
    }
    return elapsed > 0 ? media / (elapsed / 1000) : Infinity;
  }

  init(track: 0 | 1): Promise<PackagedSegment> {
    if (track === 1) return this.original.init(1);
    return this.serial(async () => {
      if (this.initSegmentCache) return this.initSegmentCache;
      if (!this.encoder.config) await this.encodeSlot(0);
      const config = this.encoder.config!;
      const bytes = initSegment(
        {
          kind: "video",
          format: "avc1",
          width: config.width,
          height: config.height,
          config: config.description,
        },
        TRANSCODE.timescale,
      );
      this.initSegmentCache = {
        bytes,
        pieces: await pieceHashes(bytes, PIECE_BYTES),
      };
      return this.initSegmentCache;
    });
  }

  segment(track: 0 | 1, index: number): Promise<PackagedSegment> {
    if (track === 1) return this.original.segment(1, index);
    return this.serial(async () => {
      const hit = this.cache.get(index);
      if (hit) return hit;
      // 已公布過、被清出快取又被要：位元組會不同，開新 config。
      if (this.announced.has(index)) this.onRegenerate?.();
      return this.encodeSlot(index);
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async encodeSlot(index: number): Promise<PackagedSegment> {
    const rows = this.model.plan.rows;
    const slot = await this.encoder.encode(index);
    this.observe(rows[index]![1] - rows[index]![0], slot.elapsedMs);
    const samples = slotSamples(slot, rows[index]![1]);
    if (samples.length === 0) throw new Error("這個時段沒有轉出畫面");
    const bytes = mediaSegment(
      index + 1,
      samples,
      this.model.timeline.offset * TRANSCODE.timescale,
    );
    const packaged = { bytes, pieces: await pieceHashes(bytes, PIECE_BYTES) };
    this.cache.set(index, packaged);
    this.announced.add(index);
    this.cachedBytes += bytes.byteLength;
    this.evict(index);
    return packaged;
  }

  private evict(keep: number) {
    for (const [index, seg] of this.cache) {
      if (this.cachedBytes <= TRANSCODE.cacheBytes) break;
      if (index === keep) continue;
      this.cache.delete(index);
      this.cachedBytes -= seg.bytes.byteLength;
    }
  }

  /** 播放中速度監控：最近 10 秒內轉出的媒體量 ÷ 耗時 < 1.1 持續 10 秒 → 太慢。 */
  private observe(media: number, elapsed: number) {
    const now = this.now();
    this.history.push({ media, elapsed, at: now });
    this.history = this.history.filter(
      (h) => now - h.at <= TRANSCODE.slowWindowMs,
    );
    const totalMedia = this.history.reduce((s, h) => s + h.media, 0);
    const totalElapsed = this.history.reduce((s, h) => s + h.elapsed, 0);
    const speed =
      totalElapsed > 0 ? totalMedia / (totalElapsed / 1000) : Infinity;
    if (speed >= TRANSCODE.runSpeed) {
      this.slowSince = null;
      return;
    }
    this.slowSince ??= now;
    if (now - this.slowSince >= TRANSCODE.slowWindowMs) this.onTooSlow?.();
  }

  close() {
    this.encoder.close();
    this.cache.clear();
  }
}
