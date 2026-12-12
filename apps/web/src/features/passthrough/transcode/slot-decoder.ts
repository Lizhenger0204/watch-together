import type { SourceModel } from "../host/source-model";
import { ptLog } from "../protocol/debug";
import { DecoderSlotError, errorCode, TranscodeError } from "./codec-setup";

const DECODE_TIMEOUT_MS = 2000;
const ENCODER_DRAIN_IDLE_MS = 50;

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
        if (this.closed || this.failure) frame.close();
        else if (this.consume) this.consume(frame);
        else this.buffered.push(frame);
      },
      error: (error) =>
        (this.failure = new TranscodeError("decoder", errorCode(error))),
    });
    try {
      this.decoder.configure(config);
    } catch (error) {
      this.close();
      throw new TranscodeError("decoder", errorCode(error));
    }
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
      await this.feedUntil(next ? next.first + next.count : sampleCount);
      this.check(checkEncoder);
      if (this.fed === sampleCount && !this.flushing) this.flush();
      const started = this.now();
      let lastProgress = started;
      let lastReceived = received;
      for (;;) {
        this.check(checkEncoder);
        consumeBuffered();
        if (drainingEncoder) {
          await drainingEncoder;
          drainingEncoder = undefined;
          continue;
        }
        this.check(checkEncoder);
        if (received > 0 && received >= count) break;
        const now = this.now();
        const elapsedMs = now - started;
        const passed = this.buffered.length > 0;
        if (!passed && !this.flushed) {
          if (received !== lastReceived) {
            lastReceived = received;
            lastProgress = now;
          }
          if (now - lastProgress >= ENCODER_DRAIN_IDLE_MS) {
            pauseForEncoder(flushEncoder());
            if (drainingEncoder) continue;
          }
          if (elapsedMs < DECODE_TIMEOUT_MS) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            continue;
          }
        }
        const completion = passed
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
          elapsedMs,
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
    } finally {
      this.consume = null;
    }
  }

  private async feedUntil(end: number) {
    const { video } = this.model;
    if (this.fed >= end) return;
    const first = this.fed;
    const data = await video.readSlice(first, end - first);
    this.check();
    for (; this.fed < end; this.fed++) {
      const s = video.samples[this.fed]!;
      this.decoder.decode(
        new EncodedVideoChunk({
          type: s.key ? "key" : "delta",
          timestamp: sampleTime(s.pts, video.timescale),
          duration: sampleTime(s.duration, video.timescale),
          data: data[this.fed - first]!,
        }),
      );
    }
  }

  private flush() {
    this.flushing = true;
    void this.decoder.flush().then(
      () => (this.flushed = true),
      (error: unknown) =>
        (this.failure ??= new TranscodeError("decoder", errorCode(error))),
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
