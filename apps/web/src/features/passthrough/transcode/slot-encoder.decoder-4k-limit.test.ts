import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorCode, failureReason, TranscodeError } from "./codec-setup";
import { TranscodeManager } from "./manager";
import { SlotEncoder } from "./slot-encoder";
import {
  fakeCodecs,
  stubVideoFrames,
  testSourceModel,
} from "./slot-encoder.fixtures";
import { TranscodeStore } from "./transcode-store";

// BUG-016 第二次：超過 4K（4096×2160）的片源只用硬體解碼，不退軟體。

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

const target = {
  height: 90,
  level: "standard",
  qp: 26,
  bitrate: 1_000_000,
  maxVideoBitrate: 50_000_000,
} as const;

describe("SlotEncoder 超過 4K 片源只用硬體解碼（BUG-016 第二次）", () => {
  it("7680×4320 片源只探測 prefer-hardware，途中丟 EncodingError 回報 transcode-decoder 且不退軟體", async () => {
    const model = await testSourceModel();
    if (model.video.entry.kind !== "video") throw new Error("no video");
    model.video.entry.width = 7680;
    model.video.entry.height = 4320;
    const probed: VideoDecoderConfig[] = [];
    const started: (HardwareAcceleration | undefined)[] = [];
    let now = 0;
    const manager = new TranscodeManager(
      () => 1,
      (m, t, audio) => {
        const fake = fakeCodecs({
          decoderAccels: [
            "prefer-hardware",
            "prefer-software",
            "no-preference",
          ],
          decoderFailsAt: ["prefer-hardware"],
          clockStepMs: 10,
        });
        const store = new TranscodeStore(
          m,
          t,
          audio,
          () => (now += 10),
          new SlotEncoder(m, t, fake.codecs),
        );
        const origClose = store.close.bind(store);
        store.close = () => {
          probed.push(...fake.decoderProbed);
          started.push(...fake.decoderStarted);
          origClose();
        };
        return store;
      },
    );
    manager.setTarget({
      targetHeight: 1080,
      level: "standard",
      maxBitrate: 8_000_000,
    });
    manager.setSource(model);
    await vi.waitFor(() => expect(manager.pending).toBe(false));
    expect(probed.length).toBeGreaterThan(0);
    expect(
      probed.every((c) => c.hardwareAcceleration === "prefer-hardware"),
    ).toBe(true);
    expect(started).toEqual(["prefer-hardware"]);
    expect(manager.issue?.reason).toBe("transcode-decoder");
    expect(manager.issue?.detail).toContain("dec=hardware ");
    expect(manager.issue?.detail).toContain("err=EncodingError");
    manager.close();
  });

  it("7680×4320 且硬體探測不支援時回報 transcode-decoder / unsupported-config，不探測軟體設定", async () => {
    const model = await testSourceModel();
    if (model.video.entry.kind !== "video") throw new Error("no video");
    model.video.entry.width = 7680;
    model.video.entry.height = 4320;
    const { codecs, decoderProbed, decoderStarted } = fakeCodecs({
      decoderAccels: ["prefer-software", "no-preference"],
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      const err = await encoder.encode(0).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TranscodeError);
      expect(failureReason(err)).toBe("transcode-decoder");
      expect(errorCode(err)).toBe("unsupported-config");
      expect(decoderProbed.length).toBeGreaterThan(0);
      expect(
        decoderProbed.every(
          (c) => c.hardwareAcceleration === "prefer-hardware",
        ),
      ).toBe(true);
      expect(decoderStarted).toEqual([]);
    } finally {
      encoder.close();
    }
  });

  it.each([
    [3840, 2160],
    [4096, 2160],
  ])(
    "4K 邊界（%ix%i）仍依序提供 hardware → software → no-preference 退路",
    async (width, height) => {
      const model = await testSourceModel();
      if (model.video.entry.kind !== "video") throw new Error("no video");
      model.video.entry.width = width;
      model.video.entry.height = height;
      const { codecs, decoderProbed, decoderStarted } = fakeCodecs({
        decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
        decoderFailsAt: ["prefer-hardware", "prefer-software"],
      });
      const encoder = new SlotEncoder(model, target, codecs);
      try {
        const slot = await encoder.encode(0);
        expect(slot.frames.length).toBeGreaterThan(0);
        expect(decoderProbed.map((c) => c.hardwareAcceleration)).toEqual(
          expect.arrayContaining([
            "prefer-hardware",
            "prefer-software",
            "no-preference",
          ]),
        );
        expect(decoderStarted).toEqual([
          "prefer-hardware",
          "prefer-software",
          "no-preference",
        ]);
        expect(encoder.acceleration).toMatchObject({
          decoder: "any",
          decoders: ["hardware", "software", "any"],
        });
      } finally {
        encoder.close();
      }
    },
  );
});
