import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSource } from "../host/source-model";
import {
  decoderColorSpace,
  encodeDecodedFrame,
  pickDecodersWithColor,
  resolveEncodedColor,
} from "./frame-encode";
import { SlotEncoder, type Codecs } from "./slot-encoder";

describe("frame-encode helpers (BUG-014)", () => {
  it("passes decoded VideoFrame directly to VideoEncoder without canvas and returns frame color", () => {
    const received: { frame: unknown; options: VideoEncoderEncodeOptions }[] =
      [];
    const encoder = {
      encode(frame: VideoFrame, options: VideoEncoderEncodeOptions) {
        received.push({ frame, options });
      },
    } as unknown as VideoEncoder;
    const frame = {
      timestamp: 123_456,
      colorSpace: {
        primaries: "smpte170m",
        transfer: "bt709",
        matrix: "smpte170m",
        fullRange: false,
      },
    } as unknown as VideoFrame;

    const color = encodeDecodedFrame(encoder, frame, 123_456, {
      keyFrame: true,
      avc: { quantizer: 22 },
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.frame).toBe(frame);
    expect(received[0]!.options).toEqual({
      keyFrame: true,
      avc: { quantizer: 22 },
    });
    expect(color).toEqual({
      primaries: 6,
      transfer: 1,
      matrix: 6,
      fullRange: false,
    });
  });

  it("rebases timestamp via VideoFrame wrapper without canvas and closes it when slot start is clamped (BUG-013 + BUG-014)", () => {
    const wrappedCalls: {
      source: unknown;
      init: VideoFrameCopyToOptions | object;
    }[] = [];
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "VideoFrame",
      class {
        timestamp: number;
        duration: number | undefined;
        close = closeSpy;
        constructor(
          source: unknown,
          init: { timestamp: number; duration?: number },
        ) {
          wrappedCalls.push({ source, init });
          this.timestamp = init.timestamp;
          this.duration = init.duration;
        }
      },
    );
    try {
      const received: unknown[] = [];
      const encoder = {
        encode(frame: VideoFrame) {
          received.push(frame);
        },
      } as unknown as VideoEncoder;
      const frame = {
        timestamp: 6_500_000,
        duration: 500_000,
        colorSpace: {
          primaries: "bt709",
          transfer: "bt709",
          matrix: "bt709",
          fullRange: false,
        },
      } as unknown as VideoFrame;

      const color = encodeDecodedFrame(encoder, frame, 6_000_000, {
        keyFrame: true,
      });

      expect(wrappedCalls).toEqual([
        { source: frame, init: { timestamp: 6_000_000, duration: 500_000 } },
      ]);
      expect((received[0] as { timestamp: number }).timestamp).toBe(6_000_000);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(color).toEqual({
        primaries: 1,
        transfer: 1,
        matrix: 1,
        fullRange: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves encoded color by preferring encoder metadata and falling back to frame then container", () => {
    expect(
      resolveEncodedColor(
        {
          primaries: "bt709",
          transfer: null,
          matrix: "bt709",
          fullRange: null,
        },
        { primaries: 6, transfer: 1, matrix: 6, fullRange: false },
        { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
      ),
    ).toEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: false,
    });

    expect(
      resolveEncodedColor(undefined, null, {
        primaries: 1,
        transfer: 1,
        matrix: 1,
        fullRange: true,
      }),
    ).toEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: true,
    });
  });

  it("falls back to probing without colorSpace when browser rejects decoder colorSpace", async () => {
    const probed: VideoDecoderConfig[] = [];
    const api = {
      async isConfigSupported(config: VideoDecoderConfig) {
        probed.push(config);
        return { supported: !config.colorSpace };
      },
    };
    const configs = await pickDecodersWithColor(
      api,
      { codec: "avc1.64002a" },
      decoderColorSpace({
        kind: "video",
        format: "avc1",
        width: 1280,
        height: 720,
        config: new Uint8Array(),
        color: { primaries: 9, transfer: 16, matrix: 9, fullRange: false },
      }),
    );
    expect(probed.some((c) => Boolean(c.colorSpace))).toBe(true);
    expect(configs[0]?.colorSpace).toBeUndefined();
  });
});

describe("SlotEncoder direct frame & color propagation (BUG-014)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        constructor(init: object) {
          Object.assign(this, init);
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("feeds decoded frames directly without createCanvas, passes container colorSpace to decoder, and records output color", async () => {
    const blob = new Blob([
      readFileSync(
        resolve(process.cwd(), "e2e/fixtures/h264-gop2-30s-aac.mp4"),
      ),
    ]);
    const opened = await openSource(blob);
    if (!opened.ok) throw new Error(opened.reason);
    const model = opened.model;
    if (model.video.entry.kind !== "video") throw new Error("no video");
    model.video.entry.color = {
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: true,
    };

    const decoderConfigs: VideoDecoderConfig[] = [];
    const decodedFrames: object[] = [];
    const encodedFrames: object[] = [];
    const state = {
      outputColorSpace: undefined as VideoColorSpaceInit | undefined,
    };

    class FakeDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      constructor(
        private readonly init: { output: (frame: unknown) => void },
      ) {}
      static async isConfigSupported() {
        return { supported: true };
      }
      configure(config: VideoDecoderConfig) {
        decoderConfigs.push(config);
        this.state = "configured";
      }
      decode(chunk: { timestamp: number; duration: number }) {
        const frame = {
          timestamp: chunk.timestamp,
          duration: chunk.duration,
          colorSpace: {
            primaries: "bt709",
            transfer: "bt709",
            matrix: "bt709",
            fullRange: true,
          },
          close: vi.fn(),
        };
        decodedFrames.push(frame);
        this.init.output(frame);
      }
      async flush() {}
      close() {
        this.state = "closed";
      }
    }

    class FakeEncoder {
      state = "unconfigured";
      private first = true;
      constructor(
        private readonly init: {
          output: (chunk: unknown, meta?: unknown) => void;
        },
      ) {}
      static async isConfigSupported() {
        return { supported: true };
      }
      configure() {
        this.state = "configured";
      }
      encode(frame: { timestamp: number }, options: VideoEncoderEncodeOptions) {
        encodedFrames.push(frame);
        this.init.output(
          {
            byteLength: 4,
            type: options.keyFrame ? "key" : "delta",
            timestamp: frame.timestamp,
            duration: 33_333,
            copyTo: (d: Uint8Array) => d.fill(1),
          },
          this.first
            ? {
                decoderConfig: {
                  codec: "avc1.64002a",
                  description: Uint8Array.of(1, 2, 3),
                  colorSpace: state.outputColorSpace,
                },
              }
            : undefined,
        );
        this.first = false;
      }
      async flush() {}
      close() {
        this.state = "closed";
      }
    }

    let now = 0;
    const codecs: Codecs = {
      VideoDecoder: FakeDecoder as unknown as typeof VideoDecoder,
      VideoEncoder: FakeEncoder as unknown as typeof VideoEncoder,
      now: () => (now += 100),
    };

    const enc = new SlotEncoder(
      model,
      {
        height: 90,
        level: "standard",
        qp: 26,
        bitrate: 1_000_000,
        maxVideoBitrate: 50_000_000,
      },
      codecs,
    );

    await enc.encode(0);

    // 1. Decoder received container colorSpace
    expect(decoderConfigs[0]?.colorSpace).toEqual({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: true,
    });
    // 2. Encoder received the exact decoded VideoFrame objects (no canvas copy), and each encoded frame was immediately closed
    expect(encodedFrames.length).toBeGreaterThan(0);
    expect(encodedFrames[0]).toBe(decodedFrames[0]);
    for (const f of encodedFrames) {
      expect(
        (f as { close: ReturnType<typeof vi.fn> }).close,
      ).toHaveBeenCalledTimes(1);
    }
    // 3. Even when encoder omitted decoderConfig.colorSpace, output config inherited frame/container color
    expect(enc.config?.color).toEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: true,
    });
    expect(enc.takeConfigChange()).toBe(false);

    // 4. Changing encoder output color triggers takeConfigChange()
    state.outputColorSpace = {
      primaries: "smpte170m",
      transfer: "bt709",
      matrix: "smpte170m",
      fullRange: false,
    };
    await enc.encode(0); // non-sequential slot forces reopen
    expect(enc.config?.color).toEqual({
      primaries: 6,
      transfer: 1,
      matrix: 6,
      fullRange: false,
    });
    expect(enc.takeConfigChange()).toBe(true);
    enc.close();
    for (const f of decodedFrames) {
      expect(
        (f as { close: ReturnType<typeof vi.fn> }).close,
      ).toHaveBeenCalledTimes(1);
    }
  });
});
