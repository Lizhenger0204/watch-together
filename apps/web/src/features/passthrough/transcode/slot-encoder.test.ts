import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSource } from "../host/source-model";
import { TranscodeError } from "./codec-setup";
import { SlotEncoder, type Codecs } from "./slot-encoder";

// BUG-012：硬體編碼器不支援或途中出錯時改軟體；錯誤分成解碼器／編碼器，讓原因分得出來。

async function model() {
  const blob = new Blob([
    readFileSync(resolve(process.cwd(), "e2e/fixtures/h264-gop2-30s-aac.mp4")),
  ]);
  const opened = await openSource(blob);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.model;
}

type Accel = HardwareAcceleration | undefined;

function fakeCodecs(opts: {
  decoderAccels?: Accel[];
  encoderAccels?: Accel[];
  /** 這種加速方式的編碼器在第一次 encode 時出錯（模擬 NVENC 工作階段用完）。 */
  encoderFailsAt?: Accel;
}) {
  const configured: Accel[] = [];
  class FakeDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor(private readonly init: { output: (frame: unknown) => void }) {}
    static async isConfigSupported(config: VideoDecoderConfig) {
      return {
        supported: (opts.decoderAccels ?? ["prefer-hardware"]).includes(
          config.hardwareAcceleration,
        ),
      };
    }
    configure() {
      this.state = "configured";
    }
    decode(chunk: { timestamp: number; duration: number }) {
      this.init.output({
        timestamp: chunk.timestamp,
        duration: chunk.duration,
        close() {},
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }
  class FakeEncoder {
    state = "unconfigured";
    private accel: Accel;
    private first = true;
    constructor(
      private readonly init: {
        output: (chunk: unknown, meta?: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static async isConfigSupported(config: VideoEncoderConfig) {
      return {
        supported: (opts.encoderAccels ?? ["prefer-hardware"]).includes(
          config.hardwareAcceleration,
        ),
      };
    }
    configure(config: VideoEncoderConfig) {
      this.accel = config.hardwareAcceleration;
      configured.push(this.accel);
      this.state = "configured";
    }
    encode(frame: { timestamp: number }, options: { keyFrame: boolean }) {
      if (this.state === "closed") throw new Error("InvalidStateError");
      if (opts.encoderFailsAt && this.accel === opts.encoderFailsAt) {
        this.state = "closed";
        this.init.error(new Error("EncodingError: hardware session lost"));
        return;
      }
      this.init.output(
        {
          byteLength: 2,
          type: options.keyFrame ? "key" : "delta",
          timestamp: frame.timestamp,
          duration: 33_333,
          copyTo: (d: Uint8Array) => d.set([1, 2]),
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
      if (this.state === "closed") throw new Error("flush on closed encoder");
    }
    close() {
      this.state = "closed";
    }
  }
  const codecs: Codecs = {
    VideoDecoder: FakeDecoder as unknown as typeof VideoDecoder,
    VideoEncoder: FakeEncoder as unknown as typeof VideoEncoder,
    createCanvas: () =>
      ({
        getContext: () => ({ drawImage() {} }),
      }) as unknown as OffscreenCanvas,
    now: () => 0,
  };
  return { codecs, configured };
}

beforeEach(() => {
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
      constructor(_canvas: unknown, init: { timestamp: number }) {
        this.timestamp = init.timestamp;
      }
      close() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const target = { height: 90, bitrate: 1_000_000 };

describe("SlotEncoder codec selection", () => {
  it("uses hardware when supported", async () => {
    const m = await model();
    const { codecs, configured } = fakeCodecs({});
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.length).toBeGreaterThan(0);
    expect(slot.frames[0]!.key).toBe(true);
    expect(configured).toEqual(["prefer-hardware"]);
    expect(enc.acceleration).toEqual({
      decoder: "hardware",
      encoder: "hardware",
    });
  });

  it("falls back to the software encoder when hardware is not supported", async () => {
    const m = await model();
    const { codecs, configured } = fakeCodecs({
      decoderAccels: ["no-preference"],
      encoderAccels: ["prefer-software"],
    });
    const enc = new SlotEncoder(m, target, codecs);
    await enc.encode(0);
    expect(configured).toEqual(["prefer-software"]);
    expect(enc.acceleration).toEqual({ decoder: "any", encoder: "software" });
  });

  it("reopens with the software encoder when hardware fails mid-way", async () => {
    const m = await model();
    const { codecs, configured } = fakeCodecs({
      encoderAccels: ["prefer-hardware", "prefer-software"],
      encoderFailsAt: "prefer-hardware",
    });
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    expect(slot.frames.length).toBeGreaterThan(0);
    expect(configured).toEqual(["prefer-hardware", "prefer-software"]);
    expect(enc.acceleration.encoder).toBe("software");
    expect(enc.config?.codec).toBe("avc1.640028-prefer-software");
  });

  it("reports an encoder failure when no candidate is left", async () => {
    const m = await model();
    const { codecs } = fakeCodecs({ encoderFailsAt: "prefer-hardware" });
    const enc = new SlotEncoder(m, target, codecs);
    const error = await enc.encode(0).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TranscodeError);
    expect((error as TranscodeError).kind).toBe("encoder");
  });

  it("classifies unsupported decoder and encoder settings", async () => {
    const m = await model();
    const noDecoder = new SlotEncoder(
      m,
      target,
      fakeCodecs({ decoderAccels: [] }).codecs,
    );
    await expect(noDecoder.encode(0)).rejects.toMatchObject({
      kind: "decoder",
    });
    const noEncoder = new SlotEncoder(
      m,
      target,
      fakeCodecs({ encoderAccels: [] }).codecs,
    );
    await expect(noEncoder.encode(0)).rejects.toMatchObject({
      kind: "encoder",
    });
  });
});
