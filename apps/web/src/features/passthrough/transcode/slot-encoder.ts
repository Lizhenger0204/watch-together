/**
 * 第二層轉碼（ADR 0007 D6、T-151）：依片段表一個時段一個時段轉碼影像。
 *
 * 管線：原片封包 → `VideoDecoder`（先硬體，codec-setup.ts）→ `OffscreenCanvas` 縮放（兼 10-bit 轉 8-bit）→
 * `VideoEncoder`（H.264、`latencyMode: 'quality'`、`avc: { format: 'avc' }`；`bitrateMode: 'quantizer'`
 * 每格指定畫質等級的 QP，不支援時用 `variable`，見 codec-setup.ts）。
 * 時間戳沿用來源（輸出時間軸）。每個時段的第一格強制關鍵影格，所以轉碼後的時段邊界與原片片段表
 * 相同，音訊直接沿用原片的段。
 *
 * 位元率保護（passthrough-transcode.md「自動安全上限」，rate-guard.ts）：`quantizer` 模式下最近幾段平均超過安全上限
 * 就調高 QP，回落後逐步調回；任一段封裝後超過 4 MiB（附錄 F §3）就調高 QP（或降低 VBR 目標）重轉該段。
 *
 * 解碼器只能從入口開始：要的時段不是「下一個」時就從它所在或之前的入口重新開始，前面的輸出丟掉。
 */
import type { TranscodeQualityLevel } from "@project/shared";
import { mediaSegmentBytes } from "../fmp4/segment";
import type { SourceModel } from "../host/source-model";
import { MAX_SEGMENT_BYTES } from "../protocol/constants";
import { ptLog } from "../protocol/debug";
import { frameBudgets } from "./frame-budget";
import { SegFlag } from "../segment/segtable";
import {
  accelName,
  errorCode,
  pickDecoders,
  pickEncoders,
  TranscodeError,
  type BitrateControl,
  type EncoderCandidate,
} from "./codec-setup";
import { RateGuard } from "./rate-guard";

export interface TranscodeTarget {
  height: number;
  /** 轉碼畫質等級（T-151）。 */
  level: TranscodeQualityLevel;
  /** `quantizer` 模式每格的目標 QP（`QUALITY_LEVEL_QP[level]`）。 */
  qp: number;
  /** `variable` 退路的參考位元率（bps，影像；實際用 `min(bitrate, maxVideoBitrate)`）。 */
  bitrate: number;
  /** 自動安全上限（bps，影像）。 */
  maxVideoBitrate: number;
  maxFramerate?: number | null;
}

export interface EncodedSlot {
  /** 每格（呈現順序）：時間戳（微秒）、時長（微秒）、是否關鍵影格、資料。 */
  frames: {
    timestamp: number;
    duration: number;
    key: boolean;
    data: Uint8Array;
  }[];
  /** 這個時段的轉碼耗時（毫秒）。 */
  elapsedMs: number;
}

export interface EncoderOutputConfig {
  codec: string;
  description: Uint8Array;
  width: number;
  height: number;
}

/** 測試可注入的 WebCodecs 建構子。 */
export interface Codecs {
  VideoDecoder: typeof VideoDecoder;
  VideoEncoder: typeof VideoEncoder;
  createCanvas(width: number, height: number): OffscreenCanvas;
  now(): number;
}

function browserCodecs(): Codecs {
  const g = globalThis as Partial<Codecs>;
  if (!g.VideoDecoder) throw new TranscodeError("decoder", "missing-api");
  if (!g.VideoEncoder) throw new TranscodeError("encoder", "missing-api");
  return {
    VideoDecoder: g.VideoDecoder,
    VideoEncoder: g.VideoEncoder,
    createCanvas: (w, h) => new OffscreenCanvas(w, h),
    now: () => performance.now(),
  };
}

/** 依輸出尺寸挑 H.264 profile／level（High；1080P 用 4.2 以支援 60 fps，4K 用 5.1）。 */
export function encoderCodec(width: number, height: number): string {
  return width * height > 1920 * 1088 ? "avc1.640033" : "avc1.64002a";
}

/** `decoderConfig.description` 可能是 ArrayBuffer 或任一 view（含 byteOffset）。 */
function copyDescription(description: AllowSharedBufferSource): Uint8Array {
  const view = ArrayBuffer.isView(description)
    ? new Uint8Array(
        description.buffer,
        description.byteOffset,
        description.byteLength,
      )
    : new Uint8Array(description);
  return view.slice();
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export class EncoderClosedError extends Error {
  constructor() {
    super("transcode-closed");
  }
}

const DECODE_TIMEOUT_MS = 2000;

export function outputSize(
  sourceWidth: number,
  sourceHeight: number,
  targetHeight: number,
) {
  const height = Math.min(targetHeight, sourceHeight) & ~1;
  const width = Math.round((sourceWidth * height) / sourceHeight / 2) * 2;
  return { width, height };
}

export class SlotEncoder {
  private decoder: VideoDecoder | null = null;
  private encoder: VideoEncoder | null = null;
  private canvas: OffscreenCanvas;
  private ctx: OffscreenCanvasRenderingContext2D;
  /** 解碼器下一個要餵的 sample（解碼順序）；-1 = 還沒開始。 */
  private fed = -1;
  /** 下一個「可以接著轉」的時段。 */
  private nextSlot = -1;
  private decoded: VideoFrame[] = [];
  private encoded: EncodedSlot["frames"] = [];
  private failure: Error | null = null;
  private closed = false;
  private readonly budgets: number[] | null;
  /** 輸出的 `decoderConfig` 與之前的不同（例如重開編碼器後 SPS／PPS 變了）。 */
  private configChanged = false;
  private decoderConfigs: VideoDecoderConfig[] = [];
  /** 支援的編碼候選（見 codec-setup.ts 的順序）；用第一個，途中出錯就丟掉換下一個。 */
  private encoderCandidates: EncoderCandidate[] = [];
  private readonly rate: RateGuard;
  private prepared: Promise<void> | null = null;
  config: EncoderOutputConfig | null = null;
  readonly width: number;
  readonly height: number;

  constructor(
    private readonly model: SourceModel,
    private readonly target: TranscodeTarget,
    private readonly codecs: Codecs = browserCodecs(),
  ) {
    this.rate = new RateGuard(
      target.qp,
      target.bitrate,
      target.maxVideoBitrate,
    );
    this.budgets = target.maxFramerate
      ? frameBudgets(model.plan.rows, target.maxFramerate)
      : null;
    const entry = model.video.entry;
    if (entry.kind !== "video") throw new Error("沒有影像");
    const size = outputSize(entry.width, entry.height, target.height);
    this.width = size.width;
    this.height = size.height;
    this.canvas = codecs.createCanvas(this.width, this.height);
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("無法建立畫布");
    this.ctx = ctx;
  }

  private sourceCodec(): string {
    const m = /codecs="([^"]+)"/.exec(this.model.video.mime);
    if (!m) throw new Error("片源 codec 字串");
    return m[1]!;
  }

  /** 讀出並清除「輸出設定改變了」旗標（倉庫據此開新 config）。 */
  takeConfigChange(): boolean {
    const changed = this.configChanged;
    this.configChanged = false;
    return changed;
  }

  private open() {
    this.resetCodecs();
    this.failure = null;
    this.encoded = [];
    const entry = this.model.video.entry;
    if (entry.kind !== "video") throw new Error("沒有影像");
    this.decoder = new this.codecs.VideoDecoder({
      output: (frame) => this.decoded.push(frame),
      error: (e) =>
        (this.failure = new TranscodeError("decoder", errorCode(e))),
    });
    try {
      this.decoder.configure(this.decoderConfigs[0]!);
    } catch (e) {
      throw new TranscodeError("decoder", errorCode(e));
    }
    this.encoder = new this.codecs.VideoEncoder({
      output: (chunk, meta) => {
        const decoderConfig = meta?.decoderConfig;
        if (decoderConfig?.description) {
          const description = copyDescription(decoderConfig.description);
          const prior = this.config;
          if (
            prior &&
            (prior.codec !== decoderConfig.codec ||
              !sameBytes(prior.description, description))
          )
            this.configChanged = true;
          this.config = {
            codec: decoderConfig.codec,
            description,
            width: this.width,
            height: this.height,
          };
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        this.encoded.push({
          timestamp: chunk.timestamp,
          duration: chunk.duration ?? 0,
          key: chunk.type === "key",
          data,
        });
      },
      error: (e) =>
        (this.failure = new TranscodeError("encoder", errorCode(e))),
    });
    const candidate = this.encoderCandidates[0]!;
    try {
      this.encoder.configure(
        candidate.mode === "variable"
          ? { ...candidate.config, bitrate: this.rate.vbrBitrate }
          : candidate.config,
      );
    } catch (e) {
      throw new TranscodeError("encoder", errorCode(e));
    }
  }

  /** 第一次轉碼前挑好編解碼器設定（BUG-012：硬體不支援改軟體，錯誤分種類）。 */
  private prepare(): Promise<void> {
    this.prepared ??= (async () => {
      const entry = this.model.video.entry;
      if (entry.kind !== "video") throw new TranscodeError("error", "no-video");
      const decoderConfigs = await pickDecoders(this.codecs.VideoDecoder, {
        codec: this.sourceCodec(),
        description: entry.config,
      });
      this.ensureOpen();
      const encoderCandidates = await pickEncoders(
        this.codecs.VideoEncoder,
        {
          codec: encoderCodec(this.width, this.height),
          width: this.width,
          height: this.height,
          ...(this.target.maxFramerate
            ? { framerate: this.target.maxFramerate }
            : {}),
          latencyMode: "quality",
          avc: { format: "avc" },
        },
        this.rate.vbrBitrate,
      );
      this.ensureOpen();
      this.decoderConfigs = decoderConfigs;
      this.encoderCandidates = encoderCandidates;
    })();
    return this.prepared;
  }

  /** 實際使用的加速方式（`hardware`／`software`／`any`；還沒挑時 null）與位元率控制，診斷用。 */
  get acceleration(): {
    decoder: ReturnType<typeof accelName>;
    encoder: ReturnType<typeof accelName>;
    mode: BitrateControl | null;
    qp: number | null;
  } {
    const candidate = this.encoderCandidates[0];
    return {
      decoder: accelName(this.decoderConfigs[0]?.hardwareAcceleration),
      encoder: accelName(candidate?.config.hardwareAcceleration),
      mode: candidate?.mode ?? null,
      qp: candidate?.mode === "quantizer" ? this.rate.qp : null,
    };
  }

  /**
   * 房主改上傳頻寬時更新安全上限（不重開）：`quantizer` 從下一段起照新上限調 QP；
   * `variable` 的目標位元率在下次重開編碼器（跳轉或換候選）時生效。
   */
  setMaxVideoBitrate(bps: number) {
    this.rate.setMaxVideoBitrate(bps);
  }

  /** 解碼器得從 `index` 所在或之前的入口開始。 */
  private restartAt(index: number) {
    const rows = this.model.plan.rows;
    let entry = index;
    while (entry > 0 && !(rows[entry]![2] & SegFlag.entry)) entry--;
    this.open();
    this.fed = this.model.plan.video[entry]!.first;
    this.nextSlot = entry;
  }

  private timeOf(seconds: number) {
    return Math.round(seconds * 1e6);
  }

  private async feedUntil(sampleEnd: number) {
    const video = this.model.video;
    const end = Math.min(sampleEnd, video.samples.length);
    if (this.fed >= end) return;
    const data = await video.readSlice(this.fed, end - this.fed);
    this.ensureOpen();
    for (let i = this.fed; i < end; i++) {
      const s = video.samples[i]!;
      const chunk = new EncodedVideoChunk({
        type: s.key ? "key" : "delta",
        timestamp: Math.round((s.pts / video.timescale) * 1e6),
        duration: Math.round((s.duration / video.timescale) * 1e6),
        data: data[i - this.fed]!,
      });
      this.live().decoder.decode(chunk);
    }
    this.fed = end;
  }

  /** 轉碼第 `index` 個時段；回傳這段的輸出。 */
  async encode(index: number): Promise<EncodedSlot> {
    this.ensureOpen();
    await this.prepare();
    this.ensureOpen();
    const started = this.codecs.now();
    let retriedDecoder = false;
    for (;;) {
      try {
        const frames = await this.encodeWithinLimit(index);
        return { frames, elapsedMs: this.codecs.now() - started };
      } catch (error) {
        this.ensureOpen();
        const cause = this.failure ?? error;
        if (cause instanceof TranscodeError) {
          if (
            !retriedDecoder &&
            (cause.kind === "decoder-no-output" ||
              cause.kind === "decoder-incomplete")
          ) {
            retriedDecoder = true;
            if (this.decoderConfigs.length > 1) this.decoderConfigs.shift();
            this.nextSlot = -1;
            continue;
          }
          if (cause.kind === "encoder" && this.encoderCandidates.length > 1) {
            this.encoderCandidates.shift();
            this.nextSlot = -1;
            continue;
          }
          throw cause;
        }
        throw new TranscodeError("error", errorCode(cause));
      }
    }
  }

  /**
   * 轉一段並守住位元率：封裝後超過 4 MiB 就調高 QP（`variable` 降低目標）從入口重轉；
   * `quantizer` 模式再依最近幾段平均調整之後的 QP。
   */
  private async encodeWithinLimit(index: number) {
    const row = this.model.plan.rows[index]!;
    for (let attempt = 0; ; attempt++) {
      const frames = await this.encodeSlot(index);
      const payload = frames.reduce((sum, f) => sum + f.data.byteLength, 0);
      const quantizer = this.encoderCandidates[0]?.mode === "quantizer";
      if (mediaSegmentBytes(frames.length, payload) <= MAX_SEGMENT_BYTES) {
        const seconds = Math.max(row[1] - row[0], 1e-3);
        this.rate.observe((payload * 8) / seconds, quantizer);
        return frames;
      }
      const before = quantizer ? this.rate.qp : this.rate.vbrBitrate;
      if (!this.rate.shrinkAfterOversize(attempt, quantizer))
        throw new TranscodeError("error", "segment-too-large");
      ptLog("transcode oversize", index, payload, before);
      this.nextSlot = -1;
    }
  }

  private async encodeSlot(index: number): Promise<EncodedSlot["frames"]> {
    if (index !== this.nextSlot) this.restartAt(index);
    const rows = this.model.plan.rows;
    const slices = this.model.plan.video;
    for (let slot = this.nextSlot; slot <= index; slot++) {
      const from = this.timeOf(rows[slot]![0]);
      const to = this.timeOf(rows[slot]![1]);
      // 餵到下一段的結尾。原片樣本已餵完就 flush，讓硬體解碼器吐出尾端的 B 幀。
      const next = slices[slot + 1];
      const sampleCount = this.model.video.samples.length;
      const alreadyFlushed = this.fed === sampleCount;
      await this.feedUntil(next ? next.first + next.count : sampleCount);
      if (this.fed < sampleCount) await this.waitDecodedPast(slot, to);
      else if (!alreadyFlushed) await this.flushDecoder(slot);
      const { encoder } = this.live();
      if (this.failure) throw this.failure;
      const framesInSlot: VideoFrame[] = [];
      while (this.decoded[0] && this.decoded[0].timestamp < to) {
        const frame = this.decoded.shift()!;
        if (frame.timestamp < from) frame.close();
        else framesInSlot.push(frame);
      }
      if (framesInSlot.length === 0) throw this.decodeWaitError(slot, false);
      this.encodeFrames(encoder, framesInSlot, this.budgets?.[slot]);
      await encoder.flush();
      this.live();
      if (this.failure) throw this.failure;
      const frames = this.encoded.filter(
        (f) => f.timestamp >= from && f.timestamp < to,
      );
      this.encoded = [];
      this.nextSlot = slot + 1;
      if (slot === index) return frames;
    }
    throw new Error("轉碼時段超出範圍");
  }

  private encodeFrames(
    encoder: VideoEncoder,
    frames: VideoFrame[],
    budget = frames.length,
  ) {
    const count = Math.min(budget, frames.length);
    const quantizer = this.encoderCandidates[0]?.mode === "quantizer";
    try {
      for (let i = 0; i < count; i++) {
        const frame = frames[Math.floor((i * frames.length) / count)]!;
        this.ctx.drawImage(frame, 0, 0, this.width, this.height);
        const scaled = new VideoFrame(this.canvas, {
          timestamp: frame.timestamp,
          duration: frame.duration ?? undefined,
        });
        try {
          encoder.encode(
            scaled,
            quantizer
              ? { keyFrame: i === 0, avc: { quantizer: this.rate.qp } }
              : { keyFrame: i === 0 },
          );
        } finally {
          scaled.close();
        }
      }
    } finally {
      for (const frame of frames) frame.close();
    }
  }

  private decodeWaitError(slot: number, partial: boolean) {
    const reason = partial ? "decoder-incomplete" : "decoder-no-output";
    ptLog(
      reason,
      slot,
      this.decoder?.decodeQueueSize ?? 0,
      this.decoded.length,
    );
    return new TranscodeError(reason, reason);
  }

  private async flushDecoder(slot: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.live().decoder.flush(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(this.decodeWaitError(slot, this.decoded.length > 0)),
            DECODE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 等解碼器吐出下一段的首格，避免把上一段的尾端 B 幀漏掉。 */
  private async waitDecodedPast(slot: number, to: number) {
    const deadline = this.codecs.now() + DECODE_TIMEOUT_MS;
    while (!this.decoded.some((frame) => frame.timestamp >= to)) {
      if (this.failure) throw this.failure;
      this.ensureOpen();
      if (this.codecs.now() >= deadline)
        throw this.decodeWaitError(slot, this.decoded.length > 0);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private ensureOpen() {
    if (this.closed) throw new EncoderClosedError();
  }

  /** `await` 之後確認沒有被 `close()`。 */
  private live(): { decoder: VideoDecoder; encoder: VideoEncoder } {
    if (!this.decoder || !this.encoder) throw new EncoderClosedError();
    return { decoder: this.decoder, encoder: this.encoder };
  }

  close() {
    this.closed = true;
    this.resetCodecs();
  }

  private resetCodecs() {
    for (const f of this.decoded) f.close();
    this.decoded = [];
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.decoder = null;
    this.encoder = null;
  }
}
