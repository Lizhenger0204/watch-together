/**
 * 第二層轉碼（ADR 0007 D6、T-151）：依片段表一個時段一個時段轉碼影像。
 *
 * 管線：原片封包 → `VideoDecoder`（先硬體，codec-setup.ts）→ 直接交給 `VideoEncoder`（原生縮放與保留色彩，frame-encode.ts；
 * H.264、`latencyMode: 'quality'`、`avc: { format: 'avc' }`；`bitrateMode: 'quantizer'`
 * 每格指定畫質等級的 QP，不支援時用 `variable`，見 codec-setup.ts）。
 * 首格放在時段起點並強制為關鍵影格，其餘時間戳沿用來源。所以轉碼後的時段邊界與原片片段表
 * 相同，音訊直接沿用原片的段。
 *
 * 位元率保護（passthrough-transcode.md「自動安全上限」，rate-guard.ts）：`quantizer` 模式下最近幾段平均超過安全上限
 * 就調高 QP，回落後逐步調回；任一段封裝後超過 4 MiB（附錄 F §3）或該段的片段預算（等級上限＝原片百分比，T-154）
 * 就調高 QP（或降低 VBR 目標）重轉該段。
 *
 * 解碼器只能從入口開始：要的時段不是「下一個」時就從它所在或之前的入口重新開始，前面的輸出丟掉。
 */
import type { TranscodeQualityLevel } from "@project/shared";
import { sameColorInfo, type VideoColorInfo } from "../fmp4/color";
import { mediaSegmentBytes } from "../fmp4/segment";
import type { SourceModel } from "../host/source-model";
import { MAX_SEGMENT_BYTES } from "../protocol/constants";
import { ptLog } from "../protocol/debug";
import { frameBudgets } from "./frame-budget";
import { SegFlag } from "../segment/segtable";
import {
  accelName,
  errorCode,
  pickEncoders,
  TranscodeError,
  type Acceleration,
  type BitrateControl,
  type EncoderCandidate,
} from "./codec-setup";
import { encoderDrain } from "./encoder-drain";
import {
  decoderColorSpace,
  encodeDecodedFrame,
  pickDecodersWithColor,
  resolveEncodedColor,
} from "./frame-encode";
import { QP_GUARD, RateGuard, sourceSlotByteLimits } from "./rate-guard";
import { decodeSlots, EncoderClosedError, SlotDecoder } from "./slot-decoder";

export { EncoderClosedError } from "./slot-decoder";

export const TRANSCODE_TIMESCALE = 90_000;

export function transcodeTick(seconds: number) {
  return Math.round(seconds * TRANSCODE_TIMESCALE);
}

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
  /** 原片畫質的片源影像平均位元率上限。 */
  sourceVideoCap?: number;
  /**
   * 等級上限（bps，影像全片平均，T-154）：全片影像位元組預算依此分配給各時段（`sourceSlotByteLimits`），
   * 每段封裝後不超過自己的預算。「原片」等於 `sourceVideoCap`。未設定時不設片段預算（只有 4 MiB 單段上限）。
   */
  levelVideoCap?: number;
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
  /** 輸出色彩資訊（供 fMP4 `colr` box，BUG-014）。 */
  color?: VideoColorInfo;
}

/** 測試可注入的 WebCodecs 建構子。 */
export interface Codecs {
  VideoDecoder: typeof VideoDecoder;
  VideoEncoder: typeof VideoEncoder;
  /** 已不再經 2D canvas 縮放；保留選填相容既有測試介面。 */
  createCanvas?: (width: number, height: number) => OffscreenCanvas;
  now(): number;
}

function browserCodecs(): Codecs {
  const g = globalThis as Partial<Codecs>;
  if (!g.VideoDecoder) throw new TranscodeError("decoder", "missing-api");
  if (!g.VideoEncoder) throw new TranscodeError("encoder", "missing-api");
  return {
    VideoDecoder: g.VideoDecoder,
    VideoEncoder: g.VideoEncoder,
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
  private decoder: SlotDecoder | null = null;
  private encoder: VideoEncoder | null = null;
  private sourceFrameColor: VideoColorInfo | null = null;
  private readonly containerColor: VideoColorInfo | undefined;
  /** 下一個「可以接著轉」的時段。 */
  private nextSlot = -1;
  private encoded: EncodedSlot["frames"] = [];
  private failure: Error | null = null;
  private closed = false;
  private readonly budgets: number[] | null;
  private readonly decodePlan: ReturnType<typeof decodeSlots>;
  /** 輸出的 `decoderConfig` 與之前的不同（例如重開編碼器後 SPS／PPS 變了）。 */
  private configChanged = false;
  private decoderConfigs: VideoDecoderConfig[] = [];
  /** 依序使用過的解碼加速方式（診斷 `dec=` 用，BUG-016）。 */
  private decoderHistory: Acceleration[] = [];
  /** 支援的編碼候選（見 codec-setup.ts 的順序）；用第一個，途中出錯就丟掉換下一個。 */
  private encoderCandidates: EncoderCandidate[] = [];
  private readonly rate: RateGuard;
  /** 各時段的影像位元組預算（等級上限分配，T-150／T-154）；沒有等級上限時 null。 */
  private readonly slotLimits: number[] | null;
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
    this.slotLimits =
      target.levelVideoCap === undefined
        ? null
        : sourceSlotByteLimits(model, target.levelVideoCap);
    this.budgets = target.maxFramerate
      ? frameBudgets(model.plan.rows, target.maxFramerate)
      : null;
    this.decodePlan = decodeSlots(model);
    const entry = model.video.entry;
    if (entry.kind !== "video") throw new Error("沒有影像");
    this.containerColor = entry.color;
    const size = outputSize(entry.width, entry.height, target.height);
    this.width = size.width;
    this.height = size.height;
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

  private open(entry: number) {
    this.resetCodecs();
    this.failure = null;
    this.encoded = [];
    const decoderConfig = this.decoderConfigs[0]!;
    const decoderAccel = accelName(decoderConfig.hardwareAcceleration);
    if (decoderAccel && this.decoderHistory.at(-1) !== decoderAccel)
      this.decoderHistory.push(decoderAccel);
    this.decoder = new SlotDecoder(
      this.model,
      this.decodePlan,
      entry,
      this.codecs.VideoDecoder,
      decoderConfig,
      () => this.codecs.now(),
    );
    this.encoder = new this.codecs.VideoEncoder({
      output: (chunk, meta) => {
        const decoderConfig = meta?.decoderConfig;
        if (decoderConfig?.description) {
          const description = copyDescription(decoderConfig.description);
          const color = resolveEncodedColor(
            decoderConfig.colorSpace,
            this.sourceFrameColor,
            this.containerColor,
          );
          const prior = this.config;
          if (
            prior &&
            (prior.codec !== decoderConfig.codec ||
              !sameBytes(prior.description, description) ||
              !sameColorInfo(prior.color, color))
          )
            this.configChanged = true;
          this.config = {
            codec: decoderConfig.codec,
            description,
            width: this.width,
            height: this.height,
            ...(color ? { color } : {}),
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
      const decoderConfigs = await pickDecodersWithColor(
        this.codecs.VideoDecoder,
        {
          codec: this.sourceCodec(),
          description: entry.config,
          codedWidth: entry.width,
          codedHeight: entry.height,
        },
        decoderColorSpace(entry),
      );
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

  /** 實際使用的加速方式（`hardware`／`software`／`any`；還沒挑時 null）、用過的解碼加速序列與位元率控制，診斷用。 */
  get acceleration(): {
    decoder: ReturnType<typeof accelName>;
    decoders: Acceleration[];
    encoder: ReturnType<typeof accelName>;
    mode: BitrateControl | null;
    qp: number | null;
  } {
    const candidate = this.encoderCandidates[0];
    return {
      decoder: accelName(this.decoderConfigs[0]?.hardwareAcceleration),
      decoders: [...this.decoderHistory],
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
    this.open(entry);
    this.nextSlot = entry;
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
          if (cause.kind === "decoder" && this.decoderConfigs.length > 1) {
            this.decoderConfigs.shift();
            this.nextSlot = -1;
            continue;
          }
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
   * 轉一段並守住位元率：封裝後超過 4 MiB 或片段預算（等級上限）就調高 QP（`variable` 降低目標）從入口重轉；
   * `quantizer` 模式再依最近幾段平均與預算用量調整之後的 QP。
   *
   * 片段預算盡力而為（方案 D，使用者 2026-12-12 決定，passthrough-transcode.md §2）：一直重轉到合格；
   * 只有 QP 已到 51（`variable` 已到 `minVbr`）仍超過片段預算（但沒超過 4 MiB）的段，才接受各次嘗試中
   * 封裝後最小的輸出（QP 較高不一定較小；只選與目前編碼器設定相同的嘗試），不讓整房退回即時轉播。
   * 重轉後大小沒有明顯變小（> 上一次 × `ineffectiveShrink`）時，下一次直接跳到上限，免得一步步重轉拖慢試轉。
   */
  private async encodeWithinLimit(index: number) {
    const row = this.model.plan.rows[index]!;
    const seconds = row[1] - row[0];
    const budgetBytes = this.slotLimits?.[index] ?? Infinity;
    const maxBytes = Math.min(MAX_SEGMENT_BYTES, budgetBytes);
    let previous = Infinity;
    let smallest: Attempt | null = null;
    for (;;) {
      const latest = await this.encodeSlot(index);
      const latestPayload = latest.reduce(
        (sum, f) => sum + f.data.byteLength,
        0,
      );
      const quantizer = this.encoderCandidates[0]?.mode === "quantizer";
      const latestBytes = mediaSegmentBytes(latest.length, latestPayload);
      let frames = latest;
      let payload = latestPayload;
      let bytes = latestBytes;
      const accept = () => {
        this.rate.observe(
          (payload * 8) / seconds,
          quantizer,
          Number.isFinite(budgetBytes)
            ? bytes / Math.max(budgetBytes, 1)
            : undefined,
        );
        return frames;
      };
      if (bytes <= maxBytes) return accept();
      const config = this.config;
      if (smallest && (!config || !sameEncoderConfig(smallest.config, config)))
        smallest = null;
      if (!smallest || bytes < smallest.bytes)
        smallest = { frames, payload, bytes, config };
      const before = quantizer ? this.rate.qp : this.rate.vbrBitrate;
      const ineffective = bytes > previous * QP_GUARD.ineffectiveShrink;
      previous = bytes;
      const overCap =
        budgetBytes < MAX_SEGMENT_BYTES ? bytes / Math.max(budgetBytes, 1) : 1;
      if (!this.rate.shrinkAfterOversize(quantizer, overCap, ineffective)) {
        if (bytes > MAX_SEGMENT_BYTES)
          throw new TranscodeError("error", "segment-too-large");
        // 改送最小的那次（與目前設定相同，見上方檢查）。
        ({ frames, payload, bytes } = smallest);
        ptLog("transcode over budget", index, bytes, budgetBytes, before);
        return accept();
      }
      ptLog("transcode oversize", index, payload, before);
      this.nextSlot = -1;
    }
  }

  private async encodeSlot(index: number): Promise<EncodedSlot["frames"]> {
    if (index !== this.nextSlot) this.restartAt(index);
    const decoder = this.decoder!;
    const encoder = this.encoder!;
    const drain = encoderDrain(encoder);
    const checkEncoder = () => {
      this.ensureOpen();
      if (this.failure) throw this.failure;
    };
    for (let slot = this.nextSlot; slot <= index; slot++) {
      const { from, count } = this.decodePlan[slot]!;
      const [start, end] = this.model.plan.rows[slot]!;
      const startTick = transcodeTick(start);
      const endTick = transcodeTick(end);
      const expected = Math.max(1, count);
      const budget = Math.min(expected, this.budgets?.[slot] ?? expected);
      let selected = 0;
      let lastTick = startTick;
      await decoder.decode(
        slot,
        (frame, ordinal) => {
          if (
            selected >= budget ||
            ordinal < Math.floor((selected * expected) / budget)
          )
            return;
          const key = selected === 0;
          const tick = key ? startTick : transcodeTick(frame.timestamp / 1e6);
          if (!key && (tick <= lastTick || tick >= endTick)) return;
          checkEncoder();
          this.encodeFrame(encoder, frame, key ? from : frame.timestamp, key);
          lastTick = tick;
          selected++;
          return drain.afterEncode();
        },
        checkEncoder,
        drain.flush,
      );
      await drain.flush();
      checkEncoder();
      const frames = this.encoded;
      this.encoded = [];
      this.nextSlot = slot + 1;
      if (slot === index) return frames;
    }
    throw new Error("轉碼時段超出範圍");
  }

  private encodeFrame(
    encoder: VideoEncoder,
    frame: VideoFrame,
    timestamp: number,
    keyFrame: boolean,
  ) {
    const quantizer = this.encoderCandidates[0]?.mode === "quantizer";
    const color = encodeDecodedFrame(
      encoder,
      frame,
      timestamp,
      quantizer ? { keyFrame, avc: { quantizer: this.rate.qp } } : { keyFrame },
    );
    if (color) this.sourceFrameColor = color;
  }

  private ensureOpen() {
    if (this.closed) throw new EncoderClosedError();
  }

  close() {
    this.closed = true;
    this.resetCodecs();
  }

  private resetCodecs() {
    this.decoder?.close();
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.decoder = null;
    this.encoder = null;
  }
}

/** 一次轉碼嘗試的輸出與當時的編碼器設定（重轉後只能改送設定相同的嘗試）。 */
type Attempt = {
  frames: EncodedSlot["frames"];
  payload: number;
  bytes: number;
  config: EncoderOutputConfig | null;
};

function sameEncoderConfig(
  a: EncoderOutputConfig | null,
  b: EncoderOutputConfig,
): boolean {
  return (
    a !== null &&
    a.codec === b.codec &&
    sameBytes(a.description, b.description) &&
    sameColorInfo(a.color, b.color)
  );
}
