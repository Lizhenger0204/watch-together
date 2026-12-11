/**
 * 第二層的片段倉庫（ADR 0007 D6、附錄 F §2）：影像來自 `SlotEncoder`，音訊沿用原片的段。
 *
 * - 轉碼不保證可重現：已公布的段被清出快取後若又被要，重新轉碼會得到不同位元組，所以要開新的
 *   config（`onRegenerate`），收看端在下一次定位時切換。
 * - 試轉 3 秒，低於 1.2 倍速不啟用；試轉通過（`startMonitor`）後，播放中連續 10 秒低於 1.1 倍速，回報 `onTooSlow`。
 * - 快取命中直接回傳，不排隊；同一段只轉一次。收看端實際的 `req` 先於預轉（公布用）的段。
 * - 快取滿時先清離「最近被要的位置」最遠的段，保留 `[E − 30 秒, E + 24 秒]`（附錄 F §2）。
 */
import { initSegment } from "../fmp4/init";
import { mediaSegment, type MuxSample } from "../fmp4/segment";
import type { PackagedSegment, TrackSegmentStore } from "../host/segment-store";
import type { SourceModel } from "../host/source-model";
import { PIECE_BYTES } from "../protocol/constants";
import { pieceHashes } from "../segment/package";
import {
  EncoderClosedError,
  SlotEncoder,
  TRANSCODE_TIMESCALE,
  transcodeTick,
  type EncodedSlot,
  type TranscodeTarget,
} from "./slot-encoder";

export const TRANSCODE = {
  timescale: TRANSCODE_TIMESCALE,
  trialSeconds: 3,
  trialSpeed: 1.2,
  runSpeed: 1.1,
  slowWindowMs: 10_000,
  cacheBytes: 192 * 1024 * 1024,
  /** 快取保留的範圍（相對最近被要的段的開始時間，秒）。 */
  keepBehind: 30,
  keepAhead: 24,
  /** 實際位元率取最近幾段（每段 ≤ 2 秒）。 */
  rateSlots: 5,
} as const;

type Job = {
  index: number;
  prefetch: boolean;
  running: boolean;
  promise: Promise<PackagedSegment>;
  start: () => Promise<unknown>;
  cancel: (error: Error) => void;
};

/** 轉碼輸出 → fMP4 樣本（沒有 B 幀：DTS = PTS；時長取相鄰差，最後一格補到時段終點）。 */
export function slotSamples(
  slot: EncodedSlot,
  slotStart: number,
  slotEnd: number,
): MuxSample[] {
  const frames = [...slot.frames].sort((a, b) => a.timestamp - b.timestamp);
  const pts = frames.map((f, i) =>
    transcodeTick(i === 0 ? slotStart : f.timestamp / 1e6),
  );
  const end = transcodeTick(slotEnd);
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
  /** 等著轉與轉碼中的段（同一段只有一份）。 */
  private jobs = new Map<number, Job>();
  private running = false;
  /** 最近一次實際被要（不是預轉）或定位入口的段：決定預轉順序與快取保留範圍。 */
  private focusIndex = 0;
  private initSegmentCache: PackagedSegment | null = null;
  private initPending: Promise<PackagedSegment> | null = null;
  private closed = false;
  /** 最近的（媒體秒數, 耗時毫秒, 完成時刻）。 */
  private history: { media: number; elapsed: number; at: number }[] = [];
  /** 最近轉出的幾段（媒體秒數與影音位元組），算實際位元率（T-151）。 */
  private rateSamples: {
    media: number;
    videoBytes: number;
    audioBytes: number;
  }[] = [];
  private slowSince: number | null = null;
  /** 試轉通過後才監控播放中速度：試轉期間的慢不能蓋掉試轉自己的結果（transcode-trial-slow）。 */
  private monitoring = false;
  onEncodeError: ((error: unknown) => void) | null = null;
  onRegenerate: (() => void) | null = null;
  onTooSlow: (() => void) | null = null;
  onBitrate: (() => void) | null = null;

  constructor(
    private readonly model: SourceModel,
    readonly target: TranscodeTarget,
    private readonly audio: TrackSegmentStore | null,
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
    return this.audio ? [0, 1] : [0];
  }

  /** 影像：已轉好（公布過）的段才有大小；沒轉好時 0（不會被要）。 */
  size(track: 0 | 1, index: number): number {
    if (track === 1) return this.audio?.size(index) ?? 0;
    return this.cache.get(index)?.bytes.byteLength ?? 0;
  }

  /**
   * 試轉（D6）：第一段當暖機（含編解碼器初始化，不計速度；只有一段時照算），
   * 再轉至少 3 秒的媒體，回傳倍速。
   */
  async trial(): Promise<number> {
    const rows = this.model.plan.rows;
    let media = 0;
    let elapsed = 0;
    for (let i = 0; i < rows.length && media < TRANSCODE.trialSeconds; i++) {
      const before = this.now();
      await this.segment(0, i);
      if (i === 0 && rows.length > 1) continue;
      elapsed += this.now() - before;
      media += rows[i]![1] - rows[i]![0];
    }
    return elapsed > 0 ? media / (elapsed / 1000) : Infinity;
  }

  /** 試轉通過、開始供應第二層：從這時起監控播放中速度（passthrough-transcode.md §6）。 */
  startMonitor() {
    this.monitoring = true;
    this.history = [];
    this.slowSince = null;
  }

  /** 診斷用：輸出尺寸、加速方式、位元率控制模式與目前 QP。 */
  get diagnostics() {
    const { width, height, acceleration } = this.encoder;
    return { width, height, ...acceleration };
  }

  /** 最近轉出幾段的影像位元率（bps）；還沒轉出時 null。 */
  get measuredVideoBitrate(): number | null {
    return this.measuredRate(false);
  }

  /** 最近轉出幾段的影音位元率（bps，房主即時顯示）；還沒轉出時 null。 */
  get actualBitrate(): number | null {
    return this.measuredRate(true);
  }

  /** 房主改上傳頻寬時更新安全上限（見 `SlotEncoder.setMaxVideoBitrate`）。 */
  setMaxVideoBitrate(bps: number) {
    this.encoder.setMaxVideoBitrate(bps);
  }

  private measuredRate(withAudio: boolean): number | null {
    let media = 0;
    let bytes = 0;
    for (const s of this.rateSamples) {
      media += s.media;
      bytes += s.videoBytes + (withAudio ? s.audioBytes : 0);
    }
    return media > 0 ? Math.round((bytes * 8) / media) : null;
  }

  init(track: 0 | 1): Promise<PackagedSegment> {
    if (this.closed) return Promise.reject(new EncoderClosedError());
    if (track === 1)
      return this.audio?.init() ?? Promise.reject(new RangeError("沒有音軌"));
    if (this.initSegmentCache) return Promise.resolve(this.initSegmentCache);
    this.initPending ??= this.buildInit().finally(() => {
      this.initPending = null;
    });
    return this.initPending;
  }

  private async buildInit(): Promise<PackagedSegment> {
    if (!this.encoder.config) await this.segment(0, 0);
    this.ensureOpen();
    const config = this.encoder.config!;
    const bytes = initSegment(
      {
        kind: "video",
        format: "avc1",
        width: config.width,
        height: config.height,
        config: config.description,
        ...(config.color ? { color: config.color } : {}),
      },
      TRANSCODE.timescale,
    );
    const pieces = await pieceHashes(bytes, PIECE_BYTES);
    this.ensureOpen();
    this.initSegmentCache = { bytes, pieces };
    return this.initSegmentCache;
  }

  /** `prefetch`：公布前的預轉（排在收看端實際的請求之後）。 */
  segment(
    track: 0 | 1,
    index: number,
    opts?: { prefetch?: boolean },
  ): Promise<PackagedSegment> {
    if (this.closed) return Promise.reject(new EncoderClosedError());
    if (track === 1)
      return (
        this.audio?.segment(index) ?? Promise.reject(new RangeError("沒有音軌"))
      );
    const prefetch = opts?.prefetch === true;
    if (!prefetch) this.focusIndex = index;
    const hit = this.cache.get(index);
    if (hit) {
      // 交出去的位元組可能被公布；之後被清出快取又被要時要開新 config。
      this.announced.add(index);
      return Promise.resolve(hit);
    }
    const existing = this.jobs.get(index);
    if (existing) {
      if (!prefetch) existing.prefetch = false;
      return existing.promise;
    }
    let start!: Job["start"];
    let cancel!: Job["cancel"];
    const promise = new Promise<PackagedSegment>((resolve, reject) => {
      cancel = reject;
      start = () => {
        // 已公布過、被清出快取又被要：位元組會不同，開新 config。
        if (this.announced.has(index)) this.regenerate();
        const run = this.encodeSlot(index);
        run.then(resolve, reject);
        return run;
      };
    });
    this.jobs.set(index, {
      index,
      prefetch,
      running: false,
      promise,
      start,
      cancel,
    });
    this.pump();
    return promise;
  }

  /** 新的定位入口：之後的預轉從這裡往後排，舊位置的預轉排到後面。 */
  focus(index: number) {
    this.focusIndex = index;
  }

  /**
   * 已公布的段被清出快取：收看端照舊公布的大小與雜湊要時，房主開新 config（附錄 F §2），
   * 這次請求回 `nack`。回傳 true = 已處理。
   */
  lost(track: 0 | 1, index: number): boolean {
    if (track !== 0 || this.cache.has(index) || !this.announced.has(index))
      return false;
    this.regenerate();
    return true;
  }

  private regenerate() {
    this.announced.clear();
    this.onRegenerate?.();
  }

  /** 下一個要轉的段：實際請求優先；預轉從最近被要的位置往後、近的先。 */
  private next(): Job | undefined {
    let best: Job | undefined;
    const rank = (job: Job) =>
      (job.prefetch ? 1e9 : 0) +
      (job.index >= this.focusIndex
        ? job.index - this.focusIndex
        : 1e6 + this.focusIndex - job.index);
    for (const job of this.jobs.values())
      if (!job.running && (!best || rank(job) < rank(best))) best = job;
    return best;
  }

  private pump() {
    if (this.running || this.closed) return;
    const job = this.next();
    if (!job) return;
    this.running = true;
    job.running = true;
    void job
      .start()
      .catch((error: unknown) => {
        if (!this.closed) this.onEncodeError?.(error);
      })
      .finally(() => {
        this.jobs.delete(job.index);
        this.running = false;
        this.pump();
      });
  }

  private async encodeSlot(index: number): Promise<PackagedSegment> {
    const rows = this.model.plan.rows;
    const slot = await this.encoder.encode(index);
    this.ensureOpen();
    if (this.encoder.takeConfigChange()) {
      // 編碼器換了 SPS／PPS（重開編碼器等）：舊的 init 與段不能混用，開新 config（ADR D6、附錄 B §5）。
      this.initSegmentCache = null;
      this.cache.clear();
      this.cachedBytes = 0;
      if (this.announced.size > 0) this.regenerate();
    }
    const [start, end] = rows[index]!;
    const samples = slotSamples(slot, start, end);
    if (samples.length === 0) throw new Error("這個時段沒有轉出畫面");
    const bytes = mediaSegment(
      index + 1,
      samples,
      this.model.timeline.offset * TRANSCODE.timescale,
    );
    const packaged = { bytes, pieces: await pieceHashes(bytes, PIECE_BYTES) };
    this.ensureOpen();
    this.observe(rows[index]![1] - rows[index]![0], slot.elapsedMs);
    this.ensureOpen();
    this.cache.set(index, packaged);
    this.announced.add(index);
    this.cachedBytes += bytes.byteLength;
    this.recordRate(
      rows[index]![1] - rows[index]![0],
      bytes.byteLength,
      this.size(1, index),
    );
    this.evict(index);
    return packaged;
  }

  private recordRate(media: number, videoBytes: number, audioBytes: number) {
    if (!(media > 0)) return;
    this.rateSamples.push({ media, videoBytes, audioBytes });
    if (this.rateSamples.length > TRANSCODE.rateSlots) this.rateSamples.shift();
    this.onBitrate?.();
  }

  /** 先清保留範圍外、離最近被要的位置最遠的段；仍超過才清範圍內的（同樣由遠到近）。 */
  private evict(keep: number) {
    if (this.cachedBytes <= TRANSCODE.cacheBytes) return;
    const rows = this.model.plan.rows;
    const at = rows[this.focusIndex]?.[0] ?? 0;
    const distance = (index: number) => {
      const start = rows[index]![0];
      const outside =
        start < at - TRANSCODE.keepBehind || start > at + TRANSCODE.keepAhead;
      return (outside ? 1e9 : 0) + Math.abs(start - at);
    };
    const order = [...this.cache.keys()]
      .filter((index) => index !== keep)
      .sort((a, b) => distance(b) - distance(a));
    for (const index of order) {
      if (this.cachedBytes <= TRANSCODE.cacheBytes) break;
      this.cachedBytes -= this.cache.get(index)!.bytes.byteLength;
      this.cache.delete(index);
    }
  }

  /** 播放中速度監控：最近 10 秒內轉出的媒體量 ÷ 耗時 < 1.1 持續 10 秒 → 太慢。 */
  private observe(media: number, elapsed: number) {
    if (!this.monitoring) return;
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

  private ensureOpen() {
    if (this.closed) throw new EncoderClosedError();
  }

  close() {
    this.closed = true;
    for (const job of this.jobs.values()) job.cancel(new EncoderClosedError());
    this.jobs.clear();
    this.encoder.close();
    this.cache.clear();
    this.cachedBytes = 0;
  }
}
