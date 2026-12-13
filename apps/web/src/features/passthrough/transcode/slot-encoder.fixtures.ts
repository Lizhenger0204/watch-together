import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";
import { openSource } from "../host/source-model";
import type { Codecs } from "./slot-encoder";

export async function testSourceModel() {
  const blob = new Blob([
    readFileSync(resolve(process.cwd(), "e2e/fixtures/h264-gop2-30s-aac.mp4")),
  ]);
  const opened = await openSource(blob);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.model;
}

type Accel = HardwareAcceleration | undefined;

interface FakeFrame {
  timestamp: number;
  duration: number;
  retain?: () => () => void;
}

export function fakeCodecs(opts: {
  decoderAccels?: Accel[];
  decoderSupported?: (config: VideoDecoderConfig) => boolean;
  decoderConfigureFailsAt?: Accel[];
  decoderFailsAt?: Accel[];
  decoderFailsAsync?: boolean;
  decoderFlushFailsAt?: Accel[];
  onDecoderOutput?: (
    accel: Accel,
    outputs: number,
    emitError: (e: unknown) => void,
  ) => void;
  decoderStalls?: Accel[];
  decoderFramesBeforeStall?: number;
  decoderSurfaceLimit?: number;
  encoderHoldsFramesUntilFlush?: boolean;
  clockStepMs?: number;
  decoderDrops?: (timestamp: number) => boolean;
  probing?: { phase: "decode" | "encode"; gate: Promise<void> };
  encoderAccels?: Accel[];
  /** 這種加速方式的編碼器在第一次 encode 時出錯（模擬 NVENC 工作階段用完）。 */
  encoderFailsAt?: Accel;
  encoderFlushFailsAt?: Accel;
  /** 支援的位元率控制（預設兩種都支援）。 */
  encoderModes?: VideoEncoderBitrateMode[];
  /** 每格輸出的位元組數（依 QP 或 VBR 目標）；預設 2。 */
  chunkBytes?: (qp: number | null, bitrate: number | undefined) => number;
}) {
  const configured: Accel[] = [];
  const configs: VideoEncoderConfig[] = [];
  const quantizers: (number | null)[] = [];
  const decoderStarted: Accel[] = [];
  const decoderProbed: VideoDecoderConfig[] = [];
  const decoderConfigured: VideoDecoderConfig[] = [];
  const decoderControls: {
    accel: Accel;
    emitError: (e: unknown) => void;
  }[] = [];
  const surfaces = { decoderPeak: 0, encoderPeak: 0, inUse: 0 };
  let now = 0;
  class FakeDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    private accel: Accel;
    private submitted = 0;
    private emitted = 0;
    private pending: { timestamp: number; duration: number }[] = [];
    private held = 0;
    private draining = false;
    private drained: (() => void) | null = null;
    constructor(
      private readonly init: {
        output: (frame: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoDecoderConfig) {
      decoderProbed.push(config);
      if (opts.probing?.phase === "decode") await opts.probing.gate;
      if (opts.decoderSupported)
        return { supported: opts.decoderSupported(config) };
      return {
        supported: (opts.decoderAccels ?? ["prefer-hardware"]).includes(
          config.hardwareAcceleration,
        ),
      };
    }
    configure(config: VideoDecoderConfig) {
      this.accel = config.hardwareAcceleration;
      decoderStarted.push(this.accel);
      decoderConfigured.push(config);
      decoderControls.push({
        accel: this.accel,
        emitError: (e) => this.init.error(e),
      });
      if (opts.decoderConfigureFailsAt?.includes(this.accel))
        throw new DOMException(
          "decoder configure rejected",
          "NotSupportedError",
        );
      this.state = "configured";
    }
    decode(chunk: { timestamp: number; duration: number }) {
      if (this.state === "closed")
        throw new DOMException("decoder closed", "InvalidStateError");
      const i = this.submitted++;
      if (opts.decoderFailsAt?.includes(this.accel)) {
        const fail = () => {
          if (this.state === "closed") return;
          this.state = "closed";
          this.init.error(
            new DOMException("hardware decode failed", "EncodingError"),
          );
        };
        if (opts.decoderFailsAsync) queueMicrotask(fail);
        else fail();
        return;
      }
      if (
        opts.decoderStalls?.includes(this.accel) &&
        i >= (opts.decoderFramesBeforeStall ?? 0)
      ) {
        this.decodeQueueSize++;
        return;
      }
      if (opts.decoderDrops?.(chunk.timestamp)) return;
      this.pending.push(chunk);
      this.decodeQueueSize++;
      if (this.pending.length === 1) queueMicrotask(() => this.drain());
    }
    private drain() {
      if (this.draining || this.state === "closed") return;
      this.draining = true;
      // WebCodecs 以呈現順序輸出，片源樣本則按解碼順序送入。
      this.pending.sort((a, b) => a.timestamp - b.timestamp);
      while (
        this.pending.length &&
        this.held < (opts.decoderSurfaceLimit ?? Infinity)
      ) {
        const chunk = this.pending.shift()!;
        this.decodeQueueSize--;
        this.held++;
        surfaces.inUse++;
        surfaces.decoderPeak = Math.max(surfaces.decoderPeak, this.held);
        let references = 1;
        const release = () => {
          if (--references !== 0) return;
          this.held--;
          surfaces.inUse--;
          if (opts.decoderSurfaceLimit) queueMicrotask(() => this.drain());
        };
        this.init.output({
          timestamp: chunk.timestamp,
          duration: chunk.duration,
          retain: () => {
            references++;
            return release;
          },
          close: release,
        });
        opts.onDecoderOutput?.(this.accel, ++this.emitted, (e) =>
          this.init.error(e),
        );
      }
      this.draining = false;
      if (!this.pending.length) this.drained?.();
    }
    async flush() {
      if (opts.decoderFlushFailsAt?.includes(this.accel))
        throw new DOMException("decoder flush rejected", "EncodingError");
      if (this.pending.length)
        await new Promise<void>((resolve) => (this.drained = resolve));
    }
    close() {
      this.state = "closed";
    }
  }
  class FakeEncoder {
    state = "unconfigured";
    // 請求已交給底層編碼器，但底層仍可持有輸入影格。
    readonly encodeQueueSize = 0;
    private pending: { output: () => void; release: () => void }[] = [];
    private accel: Accel;
    private first = true;
    constructor(
      private readonly init: {
        output: (chunk: unknown, meta?: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoEncoderConfig) {
      if (opts.probing?.phase === "encode") await opts.probing.gate;
      return {
        supported:
          (opts.encoderAccels ?? ["prefer-hardware"]).includes(
            config.hardwareAcceleration,
          ) &&
          (opts.encoderModes ?? ["quantizer", "variable"]).includes(
            config.bitrateMode ?? "variable",
          ),
      };
    }
    private bitrate: number | undefined;
    configure(config: VideoEncoderConfig) {
      this.accel = config.hardwareAcceleration;
      this.bitrate = config.bitrate;
      configured.push(this.accel);
      configs.push(config);
      this.state = "configured";
    }
    encode(frame: FakeFrame, options: VideoEncoderEncodeOptions) {
      const qp = options.avc?.quantizer ?? null;
      quantizers.push(qp);
      const size = opts.chunkBytes?.(qp, this.bitrate) ?? 2;
      if (this.state === "closed") throw new Error("InvalidStateError");
      if (opts.encoderFailsAt && this.accel === opts.encoderFailsAt) {
        this.state = "closed";
        this.init.error(new Error("EncodingError: hardware session lost"));
        return;
      }
      const output = () => this.output(frame, options, size);
      if (opts.encoderHoldsFramesUntilFlush && frame.retain) {
        this.pending.push({ output, release: frame.retain() });
        surfaces.encoderPeak = Math.max(
          surfaces.encoderPeak,
          this.pending.length,
        );
      } else {
        output();
      }
    }
    private output(
      frame: FakeFrame,
      options: VideoEncoderEncodeOptions,
      size: number,
    ) {
      this.init.output(
        {
          byteLength: size,
          type: options.keyFrame ? "key" : "delta",
          timestamp: frame.timestamp,
          duration: 33_333,
          copyTo: (d: Uint8Array) => d.fill(1),
        },
        this.first
          ? {
              decoderConfig: {
                codec: `avc1.640028-${this.accel}`,
                description: Uint8Array.of(1, 2, 3),
              },
            }
          : undefined,
      );
      this.first = false;
    }
    async flush() {
      if (opts.encoderFlushFailsAt && this.accel === opts.encoderFlushFailsAt)
        throw new DOMException("encoder flush rejected", "EncodingError");
      const pending = this.pending.splice(0);
      await Promise.resolve();
      for (const { output, release } of pending) {
        release();
        if (this.state !== "closed") output();
      }
      if (this.state === "closed") throw new Error("flush on closed encoder");
    }
    close() {
      this.state = "closed";
      for (const { release } of this.pending.splice(0)) release();
    }
  }
  const codecs: Codecs = {
    VideoDecoder: FakeDecoder as unknown as typeof VideoDecoder,
    VideoEncoder: FakeEncoder as unknown as typeof VideoEncoder,
    createCanvas: () =>
      ({
        getContext: () => ({ drawImage() {} }),
      }) as unknown as OffscreenCanvas,
    now: () => (now += opts.clockStepMs ?? 500),
  };
  return {
    codecs,
    configured,
    configs,
    quantizers,
    decoderStarted,
    decoderProbed,
    decoderConfigured,
    decoderControls,
    surfaces,
  };
}

export function stubVideoFrames() {
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(init: object) {
        Object.assign(this, init);
      }
    },
  );
  vi.stubGlobal(
    "VideoFrame",
    class {
      timestamp: number;
      retain?: FakeFrame["retain"];
      private release?: () => void;
      constructor(source: FakeFrame, init: { timestamp: number }) {
        this.timestamp = init.timestamp;
        this.retain = source.retain;
        this.release = source.retain?.();
      }
      close() {
        this.release?.();
      }
    },
  );
}
