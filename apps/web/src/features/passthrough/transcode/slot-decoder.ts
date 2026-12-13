import type { SourceModel } from "../host/source-model";
import { ptLog } from "../protocol/debug";
import { DecoderSlotError, errorCode, TranscodeError } from "./codec-setup";

const DECODE_TIMEOUT_MS = 2000;
/** 解碼停滯這麼久就先排空編碼器，再往後多餵（BUG-013）。 */
const STALL_MS = 50;
/** 前瞻每次多餵的樣本數與累計上限（HEVC DPB 最多 16 格的兩倍，passthrough-transcode-decode.md）。 */
const LOOKAHEAD_BATCH = 8;
const MAX_LOOKAHEAD = 32;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sampleTime(ticks: number, timescale: number) {
  return Math.round((ticks / timescale) * 1e6);
}

/** 位元流中的 B 幀可能與呈現它的時段分在不同片段。選格與完整性檢查都依 PTS。 */
export function decodeSlots({ plan, video }: SourceModel) {
  const slots = plan.rows.map(([from, to]) => ({
    from: Math.round(from * 1e6),
    to: Math.round(to * 1e6),
    count: 0,
  }));
  let index = 0;
  for (let i = plan.video[0]!.first; i < video.samples.length; i++) {
    const pts = sampleTime(video.samples[i]!.pts, video.timescale);
    let slot = slots[index]!;
    if (pts < slot.from || pts >= slot.to) {
      let lo = 0;
      let hi = slots.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pts < slots[mid]!.to) hi = mid;
        else lo = mid + 1;
      }
      if (lo === slots.length || pts < slots[lo]!.from) continue;
      index = lo;
      slot = slots[index]!;
    }
    slot.count++;
  }
  return slots;
}

export class EncoderClosedError extends Error {
  constructor() {
    super("transcode-closed");
  }
}

/** 解碼只從入口開始。排空編碼器期間與後續段的影格暫存後依序交付。 */
export class SlotDecoder {
  private readonly decoder: VideoDecoder;
  private fed: number;
  private buffered: VideoFrame[] = [];
  private consume: ((frame: VideoFrame) => void) | null = null;
  private failure: unknown;
  /** 解碼器本身回報的錯誤（`error` 回呼、`decode`／`flush` 失敗），獨立於編碼器錯誤記錄（BUG-016）。 */
  private ownFailure: TranscodeError | null = null;
  /** 解碼器輸出過的影格數（逾時以最後一次輸出起算）。 */
  private outputs = 0;
  private flushing = false;
  private flushed = false;
  private closed = false;

  constructor(
    private readonly model: SourceModel,
    private readonly slots: ReturnType<typeof decodeSlots>,
    entry: number,
    Decoder: typeof VideoDecoder,
    config: VideoDecoderConfig,
    private readonly now: () => number,
  ) {
    this.fed = model.plan.video[entry]!.first;
    this.decoder = new Decoder({
      output: (frame) => {
        this.outputs++;
        if (this.closed || this.failure) frame.close();
        else if (this.consume) this.consume(frame);
        else this.buffered.push(frame);
      },
      error: (error) => {
        this.failDecoder(error);
      },
    });
    try {
      this.decoder.configure(config);
    } catch (error) {
      this.close();
      throw new TranscodeError("decoder", errorCode(error));
    }
  }

  /** 解碼器本身已回報的錯誤（已關閉後不再更新），供 `SlotEncoder` 在重開或雙錯時淘汰失敗設定。 */
  get decoderFailure(): TranscodeError | null {
    return this.ownFailure;
  }

  private failDecoder(error: unknown): TranscodeError | null {
    if (this.closed) return null;
    this.ownFailure ??= new TranscodeError("decoder", errorCode(error));
    this.failure ??= this.ownFailure;
    return this.ownFailure;
  }

  async decode(
    index: number,
    accept: (frame: VideoFrame, ordinal: number) => Promise<void> | undefined,
    checkEncoder: () => void,
    flushEncoder: () => Promise<void> | undefined,
  ) {
    const { from, to, count } = this.slots[index]!;
    let received = 0;
    let lastTimestamp = from - 1;
    const startedAt = this.fed;
    let drainingEncoder: Promise<void> | undefined;
    const pauseForEncoder = (flush: Promise<void> | undefined) => {
      drainingEncoder = flush?.catch((error: unknown) => {
        this.failure ??= error;
      });
    };
    const consume = (frame: VideoFrame) => {
      try {
        if (!this.failure && frame.timestamp > lastTimestamp) {
          lastTimestamp = frame.timestamp;
          pauseForEncoder(accept(frame, received++));
        }
      } catch (error) {
        this.failure = error;
      } finally {
        frame.close();
      }
    };
    const consumeBuffered = () => {
      while (
        !drainingEncoder &&
        this.buffered.length > 0 &&
        this.buffered[0]!.timestamp < to
      ) {
        consume(this.buffered.shift()!);
      }
    };
    this.consume = (frame) => {
      if (drainingEncoder || frame.timestamp >= to) this.buffered.push(frame);
      else consume(frame);
    };
    try {
      consumeBuffered();
      const next = this.model.plan.video[index + 1];
      const sampleCount = this.model.video.samples.length;
      const feedEnd = next ? next.first + next.count : sampleCount;
      await this.feedUntil(feedEnd);
      this.check(checkEncoder);
      if (this.fed === sampleCount && !this.flushing) void this.flush();
      const lookaheadEnd = Math.min(sampleCount, feedEnd + MAX_LOOKAHEAD);
      const started = this.now();
      // 逾時從最後一次進展起算（解碼輸出、多餵樣本、排空完成），排空等待不計入。
      let lastProgress = started;
      let seenOutputs = this.outputs;
      let midFlush = false;
      const progress = () => {
        seenOutputs = this.outputs;
        lastProgress = this.now();
      };
      for (;;) {
        this.check(checkEncoder);
        consumeBuffered();
        if (drainingEncoder) {
          await drainingEncoder;
          drainingEncoder = undefined;
          progress();
          continue;
        }
        this.check(checkEncoder);
        // 片中排空沒有完成：解碼器已要求關鍵影格，不能接著餵，按逾時重試。
        const flushStuck = this.flushing && !this.flushed && midFlush;
        if (!flushStuck && received > 0 && received >= count) break;
        const passed = this.buffered.length > 0;
        if (!flushStuck && !passed && !this.flushed) {
          if (this.outputs !== seenOutputs) progress();
          const idleMs = this.now() - lastProgress;
          if (idleMs >= STALL_MS) {
            pauseForEncoder(flushEncoder());
            if (drainingEncoder) continue;
            if (!this.flushing && this.fed < lookaheadEnd) {
              await this.feedUntil(
                Math.min(lookaheadEnd, this.fed + LOOKAHEAD_BATCH),
              );
              if (this.fed === sampleCount) void this.flush();
              progress();
              continue;
            }
            if (!this.flushing && this.decoder.decodeQueueSize === 0) {
              midFlush = true;
              await this.flushWithin(DECODE_TIMEOUT_MS);
              progress();
              continue;
            }
          }
          if (idleMs < DECODE_TIMEOUT_MS) {
            await delay(5);
            continue;
          }
        }
        const completion = flushStuck
          ? "timeout"
          : passed
            ? "boundary"
            : this.flushed
              ? "flush"
              : "timeout";
        const slot = {
          index,
          received,
          expected: count,
          from: from / 1e6,
          to: to / 1e6,
          completion,
        } satisfies DecoderSlotError["slot"];
        const fields = {
          ...slot,
          first: startedAt,
          fed: this.fed,
          queue: this.decoder.decodeQueueSize,
          elapsedMs: this.now() - started,
        };
        if (received === 0 || completion === "timeout") {
          const error = new DecoderSlotError(slot);
          ptLog(error.code, fields);
          throw error;
        }
        ptLog("decoder-missing-frames", fields);
        break;
      }
      this.check(checkEncoder);
      if (this.flushed && this.fed < sampleCount) this.resume();
    } finally {
      this.consume = null;
    }
  }

  /** 片中排空後解碼器要從關鍵影格接續；下一個樣本不是就退回最近的入口重新餵。 */
  private resume() {
    const { entries, samples } = this.model.video;
    let at = this.fed;
    if (!samples[at]!.key) {
      let lo = 0;
      let hi = entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (entries[mid]! <= at) lo = mid + 1;
        else hi = mid;
      }
      at = entries[lo - 1] ?? entries[0]!;
    }
    ptLog("decoder-resume", { fed: this.fed, from: at });
    this.fed = at;
    this.flushing = false;
    this.flushed = false;
  }

  private async feedUntil(end: number) {
    const { video } = this.model;
    if (this.fed >= end) return;
    const first = this.fed;
    const data = await video.readSlice(first, end - first);
    this.check();
    for (; this.fed < end; this.fed++) {
      this.check();
      const s = video.samples[this.fed]!;
      try {
        this.decoder.decode(
          new EncodedVideoChunk({
            type: s.key ? "key" : "delta",
            timestamp: sampleTime(s.pts, video.timescale),
            duration: sampleTime(s.duration, video.timescale),
            data: data[this.fed - first]!,
          }),
        );
      } catch (error) {
        const failed = this.failDecoder(error);
        throw failed ?? new EncoderClosedError();
      }
    }
  }

  /** 片中排空，最多等 `ms`；逾時時 `flushing` 仍為 true、`flushed` 為 false。 */
  private async flushWithin(ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.flush(),
        new Promise((resolve) => (timer = setTimeout(resolve, ms))),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private flush() {
    this.flushing = true;
    let pending: Promise<void>;
    try {
      pending = this.decoder.flush();
    } catch (error) {
      this.failDecoder(error);
      return Promise.resolve();
    }
    return pending.then(
      () => {
        this.flushed = true;
      },
      (error: unknown) => {
        this.failDecoder(error);
      },
    );
  }

  private check(checkEncoder?: () => void) {
    if (this.closed) throw new EncoderClosedError();
    checkEncoder?.();
    if (this.failure) throw this.failure;
  }

  close() {
    this.closed = true;
    for (const frame of this.buffered) frame.close();
    this.buffered = [];
    if (this.decoder.state !== "closed") this.decoder.close();
  }
}
