import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../transport/p2p/test-fixtures";
import type { TimedSample } from "../timeline/types";
import type { SegRow } from "../segment/segtable";
import { openSource } from "../host/source-model";
import { failureReason, TranscodeError } from "./codec-setup";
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
  decoderStalls?: Accel[];
  decoderFramesBeforeStall?: number;
  decoderSurfaceLimit?: number;
  probing?: { phase: "decode" | "encode"; gate: Promise<void> };
  encoderAccels?: Accel[];
  /** 這種加速方式的編碼器在第一次 encode 時出錯（模擬 NVENC 工作階段用完）。 */
  encoderFailsAt?: Accel;
  /** 支援的位元率控制（預設兩種都支援）。 */
  encoderModes?: VideoEncoderBitrateMode[];
  /** 每格輸出的位元組數（依 QP 或 VBR 目標）；預設 2。 */
  chunkBytes?: (qp: number | null, bitrate: number | undefined) => number;
}) {
  const configured: Accel[] = [];
  const configs: VideoEncoderConfig[] = [];
  const quantizers: (number | null)[] = [];
  const decoderStarted: Accel[] = [];
  let now = 0;
  class FakeDecoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    private accel: Accel;
    private submitted = 0;
    private pending: { timestamp: number; duration: number }[] = [];
    private held = 0;
    private draining = false;
    private drained: (() => void) | null = null;
    constructor(private readonly init: { output: (frame: unknown) => void }) {}
    static async isConfigSupported(config: VideoDecoderConfig) {
      if (opts.probing?.phase === "decode") await opts.probing.gate;
      return {
        supported: (opts.decoderAccels ?? ["prefer-hardware"]).includes(
          config.hardwareAcceleration,
        ),
      };
    }
    configure(config: VideoDecoderConfig) {
      this.accel = config.hardwareAcceleration;
      decoderStarted.push(this.accel);
      this.state = "configured";
    }
    decode(chunk: { timestamp: number; duration: number }) {
      const i = this.submitted++;
      if (
        opts.decoderStalls?.includes(this.accel) &&
        i >= (opts.decoderFramesBeforeStall ?? 0)
      ) {
        this.decodeQueueSize++;
        return;
      }
      this.pending.push(chunk);
      this.decodeQueueSize++;
      this.drain();
    }
    private drain() {
      if (this.draining || this.state === "closed") return;
      this.draining = true;
      while (
        this.pending.length &&
        this.held < (opts.decoderSurfaceLimit ?? Infinity)
      ) {
        const chunk = this.pending.shift()!;
        this.decodeQueueSize--;
        this.held++;
        this.init.output({
          timestamp: chunk.timestamp,
          duration: chunk.duration,
          close: () => {
            this.held--;
            if (opts.decoderSurfaceLimit) queueMicrotask(() => this.drain());
          },
        });
      }
      this.draining = false;
      if (!this.pending.length) this.drained?.();
    }
    async flush() {
      if (this.pending.length)
        await new Promise<void>((resolve) => (this.drained = resolve));
    }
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
    encode(frame: { timestamp: number }, options: VideoEncoderEncodeOptions) {
      const qp = options.avc?.quantizer ?? null;
      quantizers.push(qp);
      const size = opts.chunkBytes?.(qp, this.bitrate) ?? 2;
      if (this.state === "closed") throw new Error("InvalidStateError");
      if (opts.encoderFailsAt && this.accel === opts.encoderFailsAt) {
        this.state = "closed";
        this.init.error(new Error("EncodingError: hardware session lost"));
        return;
      }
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
    now: () => (now += 500),
  };
  return { codecs, configured, configs, quantizers, decoderStarted };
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

const target = {
  height: 90,
  level: "standard",
  qp: 26,
  bitrate: 1_000_000,
  maxVideoBitrate: 50_000_000,
} as const;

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
      mode: "quantizer",
      qp: 26,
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
    expect(enc.acceleration).toEqual({
      decoder: "any",
      encoder: "software",
      mode: "quantizer",
      qp: 26,
    });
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
    // 硬體 quantizer → 硬體 variable 都失敗後改軟體。
    expect(configured).toEqual([
      "prefer-hardware",
      "prefer-hardware",
      "prefer-software",
    ]);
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

describe("SlotEncoder 畫質等級（T-151）", () => {
  it("每格帶畫質等級的 QP，quantizer 設定不帶 bitrate", async () => {
    const m = await model();
    const { codecs, configs, quantizers } = fakeCodecs({});
    const enc = new SlotEncoder(m, target, codecs);
    await enc.encode(0);
    expect(configs[0]).toMatchObject({
      bitrateMode: "quantizer",
      hardwareAcceleration: "prefer-hardware",
    });
    expect(configs[0]!.bitrate).toBeUndefined();
    expect(quantizers.length).toBeGreaterThan(0);
    expect(quantizers.every((q) => q === 26)).toBe(true);
  });

  it("硬體不支援 quantizer 時用硬體 variable，目標為等級位元率與安全上限的較小者", async () => {
    const m = await model();
    const { codecs, configs, quantizers } = fakeCodecs({
      encoderAccels: ["prefer-hardware", "prefer-software"],
      encoderModes: ["variable"],
    });
    const enc = new SlotEncoder(
      m,
      { ...target, bitrate: 8_000_000, maxVideoBitrate: 5_000_000 },
      codecs,
    );
    await enc.encode(0);
    expect(configs[0]).toMatchObject({
      bitrateMode: "variable",
      bitrate: 5_000_000,
      hardwareAcceleration: "prefer-hardware",
    });
    expect(quantizers.every((q) => q === null)).toBe(true);
    expect(enc.acceleration).toMatchObject({ mode: "variable", qp: null });
  });

  it("單段超過 4 MiB 時調高 QP 重轉，之後的段沿用較高 QP", async () => {
    const m = await model();
    const { codecs, quantizers } = fakeCodecs({
      // QP 26 時每格 400 KB（一段 > 4 MiB），QP 30 起每格 20 KB。
      chunkBytes: (qp) => ((qp ?? 0) < 30 ? 400_000 : 20_000),
    });
    const enc = new SlotEncoder(m, target, codecs);
    const slot = await enc.encode(0);
    const bytes = slot.frames.reduce((s, f) => s + f.data.byteLength, 0);
    expect(bytes).toBeLessThan(4 * 1024 * 1024);
    expect(quantizers).toContain(30);
    expect(enc.acceleration.qp).toBe(30);
  });

  it("QP 調到上限仍超過 4 MiB 時回報 segment-too-large", async () => {
    const m = await model();
    const { codecs } = fakeCodecs({ chunkBytes: () => 400_000 });
    const enc = new SlotEncoder(m, target, codecs);
    await expect(enc.encode(0)).rejects.toMatchObject({
      kind: "error",
      code: "segment-too-large",
    });
  });

  it("最近幾段平均超過安全上限時調高 QP，回落後逐步回到目標 QP", async () => {
    const m = await model();
    let big = true;
    const { codecs } = fakeCodecs({ chunkBytes: () => (big ? 20_000 : 200) });
    // 每格 20 KB、約 30 fps ≈ 4.8 Mbps，安全上限 2 Mbps。
    const enc = new SlotEncoder(
      m,
      { ...target, maxVideoBitrate: 2_000_000 },
      codecs,
    );
    await enc.encode(0);
    expect(enc.acceleration.qp).toBe(28);
    big = false;
    for (let i = 1; i <= 3; i++) await enc.encode(i);
    expect(enc.acceleration.qp).toBe(27);
  });
});

it("硬體解碼沒有輸出時在同一段改用軟體，保留段首關鍵影格", async () => {
  const { codecs, decoderStarted } = fakeCodecs({
    decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
    decoderStalls: ["prefer-hardware"],
  });
  const encoder = new SlotEncoder(await model(), target, codecs);
  const { frames } = await encoder.encode(0);
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames[0]?.key).toBe(true);
});

it("解碼只到段中時重試，送出完整段且計入第一次等待的耗時", async () => {
  const src = await model();
  const { codecs, decoderStarted } = fakeCodecs({
    decoderAccels: ["prefer-hardware", "prefer-software"],
    decoderStalls: ["prefer-hardware"],
    decoderFramesBeforeStall: 1,
  });
  const encoder = new SlotEncoder(src, target, codecs);
  const { frames, elapsedMs } = await encoder.encode(0);
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
  expect(frames).toHaveLength(src.plan.video[0]!.count);
  expect(elapsedMs).toBeGreaterThanOrEqual(2000);
});

it("重試也沒有解到段尾時，不回傳部分影格", async () => {
  const { codecs } = fakeCodecs({
    decoderStalls: ["prefer-hardware"],
    decoderFramesBeforeStall: 1,
  });
  const encoder = new SlotEncoder(await model(), target, codecs);
  await expect(encoder.encode(0).catch(failureReason)).resolves.toBe(
    "transcode-decoder-incomplete",
  );
});

it("重開解碼器後仍沒有輸出時回報專用原因", async () => {
  const { codecs, decoderStarted } = fakeCodecs({
    decoderStalls: ["prefer-hardware"],
  });
  const encoder = new SlotEncoder(await model(), target, codecs);
  await expect(encoder.encode(0).catch(failureReason)).resolves.toBe(
    "transcode-decoder-no-output",
  );
  expect(decoderStarted).toEqual(["prefer-hardware", "prefer-hardware"]);
});

it("解碼表面少於單段影格時，仍可轉完整段、續段及片尾", async () => {
  const src = await model();
  const pts = [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100];
  src.video = {
    ...src.video,
    timescale: 1000,
    samples: pts.map((tick, i) => ({
      pts: tick,
      dts: tick,
      duration: 100,
      key: i === 0,
      size: 1,
    })),
    readSlice: async (_first, count) =>
      Array.from({ length: count }, () => Uint8Array.of(1)),
  };
  src.plan = {
    rows: [
      [0, 0.4, 1],
      [0.4, 0.8, 0],
      [0.8, 1.2, 2],
    ],
    video: [0, 4, 8].map((first) => ({ first, count: 4, bytes: 4 })),
    audio: null,
  };
  const { codecs } = fakeCodecs({ decoderSurfaceLimit: 2 });
  const encoder = new SlotEncoder(src, { ...target, maxFramerate: 5 }, codecs);
  for (let slot = 0; slot < 3; slot++) {
    const { frames } = await encoder.encode(slot);
    expect(frames.map(({ timestamp, key }) => [timestamp, key])).toEqual([
      [slot * 400_000, true],
      [slot * 400_000 + 200_000, false],
    ]);
  }
  encoder.close();
});

it.each(["decode", "encode"] as const)(
  "在 %s 支援探測期間取消，完成後不開啟編解碼器",
  async (phase) => {
    const gate = deferred<void>();
    const { codecs, decoderStarted, configured } = fakeCodecs({
      probing: { phase, gate: gate.promise },
    });
    const probe = vi.spyOn(
      phase === "decode" ? codecs.VideoDecoder : codecs.VideoEncoder,
      "isConfigSupported",
    );
    const encoder = new SlotEncoder(await model(), target, codecs);
    const result = encoder.encode(0);
    const rejected = expect(result).rejects.toThrow("transcode-closed");
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    encoder.close();
    gate.resolve();
    await rejected;
    expect(decoderStarted).toEqual([]);
    expect(configured).toEqual([]);
  },
);

it.each([[[61, 61, 61, 61]], [[24, 87, 45, 60, 1]]])(
  "60 降 24 FPS 時依整條時間軸分配 %j 段的影格，仍保留每段首格",
  async (sizes) => {
    const src = await model();
    const slides = [];
    const rows: SegRow[] = [];
    const samples: TimedSample[] = [];
    for (const count of sizes) {
      const first = samples.length;
      slides.push({ first, count, bytes: count });
      rows.push([first / 60, (first + count) / 60, 1]);
      for (let n = 0; n < count; n++) {
        const tick = (first + n) * 1000;
        samples.push({
          pts: tick,
          dts: tick,
          duration: 1000,
          size: 1,
          key: n === 0,
        });
      }
    }
    src.video = {
      ...src.video,
      timescale: 60_000,
      samples,
      readSlice: async (_first, count) =>
        Array.from({ length: count }, () => Uint8Array.of(1)),
    };
    src.plan = { ...src.plan, rows, video: slides };
    const encoder = new SlotEncoder(
      src,
      { ...target, maxFramerate: 24 },
      fakeCodecs({}).codecs,
    );
    let frames = 0;
    for (let slot = 0; slot < sizes.length; slot++) {
      const length = Math.floor(rows[slot]![1] * 24);
      const output = await encoder.encode(slot);
      expect(output.frames[0]).toMatchObject({
        key: true,
        timestamp: Math.round(rows[slot]![0] * 1e6),
      });
      frames += output.frames.length;
      expect(frames).toBeLessThanOrEqual(length);
    }
    expect(frames).toBe(Math.floor(rows.at(-1)![1] * 24));
  },
);
