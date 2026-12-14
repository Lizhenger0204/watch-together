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

// BUG-016：探測解碼器帶片源尺寸；途中解碼器回報錯誤時改用下一組設定，診斷 dec= 記錄換過的路徑。

beforeEach(stubVideoFrames);
afterEach(() => vi.unstubAllGlobals());

const target = {
  height: 90,
  level: "standard",
  qp: 26,
  bitrate: 1_000_000,
  maxVideoBitrate: 50_000_000,
} as const;

describe("SlotEncoder 解碼器退回與探測尺寸（BUG-016）", () => {
  it("探測（isConfigSupported）與 configure 收到的設定都帶有 codedWidth 與 codedHeight", async () => {
    const model = await testSourceModel();
    if (model.video.entry.kind !== "video") throw new Error("no video");
    const { width, height } = model.video.entry;
    const { codecs, decoderProbed, decoderConfigured } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      await encoder.encode(0);
      expect(decoderProbed.length).toBeGreaterThanOrEqual(3);
      for (const config of decoderProbed) {
        expect(config.codedWidth).toBe(width);
        expect(config.codedHeight).toBe(height);
      }
      expect(decoderConfigured).toHaveLength(1);
      expect(decoderConfigured[0]).toMatchObject({
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration: "prefer-hardware",
      });
    } finally {
      encoder.close();
    }
  });

  it("4K 以下片源在探測時依尺寸排除硬體設定後，直接用軟體設定且診斷只記 software", async () => {
    const model = await testSourceModel();
    if (model.video.entry.kind !== "video") throw new Error("no video");
    model.video.entry.width = 3840;
    model.video.entry.height = 2160;
    const { codecs, decoderStarted, decoderConfigured } = fakeCodecs({
      decoderSupported: (config) =>
        config.hardwareAcceleration !== "prefer-hardware" ||
        (config.codedWidth ?? 0) <= 1920,
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      const slot = await encoder.encode(0);
      expect(slot.frames.length).toBeGreaterThan(0);
      expect(decoderStarted).toEqual(["prefer-software"]);
      expect(decoderConfigured[0]).toMatchObject({
        codedWidth: 3840,
        codedHeight: 2160,
      });
      expect(encoder.acceleration).toMatchObject({
        decoder: "software",
        decoders: ["software"],
      });
    } finally {
      encoder.close();
    }
  });

  it.each([false, true])(
    "硬體解碼 error 回呼丟 EncodingError（async=%s）時改用軟體設定，後續段沿用且診斷顯示換過",
    async (decoderFailsAsync) => {
      const model = await testSourceModel();
      const { codecs, decoderStarted } = fakeCodecs({
        decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
        decoderFailsAt: ["prefer-hardware"],
        decoderFailsAsync,
      });
      const encoder = new SlotEncoder(model, target, codecs);
      try {
        const first = await encoder.encode(0);
        expect(first.frames.length).toBeGreaterThan(0);
        expect(first.frames[0]?.key).toBe(true);
        expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
        expect(encoder.acceleration).toMatchObject({
          decoder: "software",
          decoders: ["hardware", "software"],
        });

        // 後續段沿用軟體設定，不再回頭試硬體；非連續段重開也不重複記錄。
        const second = await encoder.encode(1);
        expect(second.frames.length).toBeGreaterThan(0);
        const jumped = await encoder.encode(0);
        expect(jumped.frames.length).toBeGreaterThan(0);
        expect(decoderStarted).toEqual([
          "prefer-hardware",
          "prefer-software",
          "prefer-software",
        ]);
        expect(encoder.acceleration.decoders).toEqual(["hardware", "software"]);
      } finally {
        encoder.close();
      }
    },
  );

  it("configure 或 flush 失敗時也會依序改用下一組解碼設定", async () => {
    const model = await testSourceModel();
    const { codecs: cfgCodecs, decoderStarted: cfgStarted } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
      decoderConfigureFailsAt: ["prefer-hardware"],
    });
    const cfgEncoder = new SlotEncoder(model, target, cfgCodecs);
    try {
      const slot = await cfgEncoder.encode(0);
      expect(slot.frames.length).toBeGreaterThan(0);
      expect(cfgStarted).toEqual(["prefer-hardware", "prefer-software"]);
      expect(cfgEncoder.acceleration.decoders).toEqual([
        "hardware",
        "software",
      ]);
    } finally {
      cfgEncoder.close();
    }

    const lastIndex = model.plan.rows.length - 1;
    const { codecs: flushCodecs, decoderStarted: flushStarted } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
      decoderFlushFailsAt: ["prefer-hardware"],
    });
    const flushEncoder = new SlotEncoder(model, target, flushCodecs);
    try {
      const slot = await flushEncoder.encode(lastIndex);
      expect(slot.frames.length).toBeGreaterThan(0);
      expect(flushStarted).toEqual(["prefer-hardware", "prefer-software"]);
      expect(flushEncoder.acceleration.decoders).toEqual([
        "hardware",
        "software",
      ]);
    } finally {
      flushEncoder.close();
    }
  });

  it("所有支援的解碼設定都出錯時回報 transcode-decoder，且每組只試一次", async () => {
    const model = await testSourceModel();
    const { codecs, decoderStarted } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
      decoderFailsAt: ["prefer-hardware", "prefer-software", "no-preference"],
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      const error = await encoder.encode(0).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TranscodeError);
      expect(failureReason(error)).toBe("transcode-decoder");
      expect(errorCode(error)).toBe("EncodingError");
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
  });

  it("TranscodeManager 診斷 dec= 依序顯示用過的解碼加速方式，不洩漏錯誤原文且限制 200 字內", async () => {
    const model = await testSourceModel();
    const runManager = async (
      decoderAccels: HardwareAcceleration[],
      decoderFailsAt: HardwareAcceleration[],
      trialSpeed?: number,
    ) => {
      let now = 0;
      const manager = new TranscodeManager(
        () => 1,
        (m, t, audio) => {
          const { codecs } = fakeCodecs({
            decoderAccels,
            decoderFailsAt,
            clockStepMs: 10,
          });
          const enc = new SlotEncoder(m, t, codecs);
          const store = new TranscodeStore(m, t, audio, () => (now += 10), enc);
          if (trialSpeed !== undefined) {
            const realTrial = store.trial.bind(store);
            store.trial = async () => {
              await realTrial();
              return trialSpeed;
            };
          }
          return store;
        },
      );
      manager.setTarget({
        targetHeight: 90,
        level: "standard",
        maxBitrate: 8_000_000,
      });
      manager.setSource(model);
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      return manager;
    };

    // 全部解碼設定失敗：dec=hardware>software>any，reason=transcode-decoder，不帶原始錯誤文字。
    const allFailed = await runManager(
      ["prefer-hardware", "prefer-software", "no-preference"],
      ["prefer-hardware", "prefer-software", "no-preference"],
    );
    expect(allFailed.issue?.reason).toBe("transcode-decoder");
    expect(allFailed.issue?.detail).toContain("dec=hardware>software>any");
    expect(allFailed.issue?.detail).toContain("err=EncodingError");
    expect(allFailed.issue?.detail).not.toContain("hardware decode failed");
    expect(allFailed.issue!.detail.length).toBeLessThanOrEqual(200);
    allFailed.close();

    // 硬體失敗改軟體後試轉因速度不足被拒：診斷仍呈現 dec=hardware>software。
    const switchedSlow = await runManager(
      ["prefer-hardware", "prefer-software"],
      ["prefer-hardware"],
      0.8,
    );
    expect(switchedSlow.issue?.reason).toBe("transcode-trial-slow");
    expect(switchedSlow.issue?.detail).toContain("dec=hardware>software ");
    expect(switchedSlow.issue?.detail).toContain("speed=0.80x");
    switchedSlow.close();

    // 只用過一種時維持 dec=hardware。
    const singleSlow = await runManager(["prefer-hardware"], [], 0.8);
    expect(singleSlow.issue?.reason).toBe("transcode-trial-slow");
    expect(singleSlow.issue?.detail).toContain("dec=hardware ");
    singleSlow.close();
  });

  it("no-output 重試換過設定時記錄路徑，只剩單一設定重試時不重複列出", async () => {
    const model = await testSourceModel();
    const switched = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
      decoderStalls: ["prefer-hardware"],
    });
    const enc1 = new SlotEncoder(model, target, switched.codecs);
    try {
      await enc1.encode(0);
      expect(enc1.acceleration.decoders).toEqual(["hardware", "software"]);
    } finally {
      enc1.close();
    }

    const single = fakeCodecs({
      decoderAccels: ["prefer-hardware"],
      decoderStalls: ["prefer-hardware"],
    });
    const enc2 = new SlotEncoder(model, target, single.codecs);
    try {
      await expect(enc2.encode(0).catch(failureReason)).resolves.toBe(
        "transcode-decoder-no-output",
      );
      expect(single.decoderStarted).toEqual([
        "prefer-hardware",
        "prefer-hardware",
      ]);
      expect(enc2.acceleration.decoders).toEqual(["hardware"]);
    } finally {
      enc2.close();
    }
  });

  it("跳段：第 0 段成功後前瞻報錯，再要求第 0 段改用軟體設定且診斷記錄 hardware>software", async () => {
    const model = await testSourceModel();
    const { codecs, decoderStarted, decoderControls } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
    });
    const encoder = new SlotEncoder(model, target, codecs);
    let now = 0;
    const store = new TranscodeStore(
      model,
      target,
      null,
      () => (now += 10),
      encoder,
    );
    try {
      await encoder.encode(0);
      expect(decoderStarted).toEqual(["prefer-hardware"]);
      // 第 0 段完成後，前瞻樣本使仍在開啟中的硬體解碼器回報錯誤。
      decoderControls[0]!.emitError(
        new DOMException("lookahead decode error", "EncodingError"),
      );
      // 接著跳回第 0 段（非 nextSlot）：不可丟掉舊失敗而重開硬體設定。
      const second = await encoder.encode(0);
      expect(second.frames.length).toBeGreaterThan(0);
      expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
      expect(store.diagnostics).toMatchObject({
        decoder: "software",
        decoders: ["hardware", "software"],
      });
      // 透過 TranscodeManager 產出的診斷字串呈現 dec=hardware>software。
      const manager = new TranscodeManager(
        () => 1,
        () => {
          store.trial = async () => 0.8;
          return store;
        },
      );
      manager.setTarget({
        targetHeight: 90,
        level: "standard",
        maxBitrate: 8_000_000,
      });
      manager.setSource(model);
      await vi.waitFor(() => expect(manager.pending).toBe(false));
      expect(manager.issue?.detail).toContain("dec=hardware>software ");
      manager.close();
    } finally {
      store.close();
    }

    // 只剩一組設定時，前瞻報錯後跳段直接回報 transcode-decoder，不重開失敗設定。
    const single = fakeCodecs({ decoderAccels: ["prefer-hardware"] });
    const singleEnc = new SlotEncoder(model, target, single.codecs);
    try {
      await singleEnc.encode(0);
      single.decoderControls[0]!.emitError(
        new DOMException("lookahead decode error", "EncodingError"),
      );
      const err = await singleEnc.encode(0).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TranscodeError);
      expect(failureReason(err)).toBe("transcode-decoder");
      expect(errorCode(err)).toBe("EncodingError");
      expect(single.decoderStarted).toEqual(["prefer-hardware"]);
    } finally {
      singleEnc.close();
    }
  });

  it("同輪雙錯：先編碼器錯、再硬體解碼器錯，下一次直接換成軟體編碼與軟體解碼", async () => {
    const model = await testSourceModel();
    const { codecs, configured, decoderStarted } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
      encoderAccels: ["prefer-hardware", "prefer-software"],
      encoderModes: ["quantizer"],
      encoderFailsAt: "prefer-hardware",
      onDecoderOutput: (accel, outputs, emitError) => {
        // 第 1 格已觸發硬體編碼器錯誤、第 2 格 consume 已記下編碼錯誤後，硬體解碼器也回報錯誤。
        if (accel === "prefer-hardware" && outputs === 2) {
          emitError(new DOMException("hardware decode error", "EncodingError"));
        }
      },
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      const slot = await encoder.encode(0);
      expect(slot.frames.length).toBeGreaterThan(0);
      expect(configured).toEqual(["prefer-hardware", "prefer-software"]);
      expect(decoderStarted).toEqual(["prefer-hardware", "prefer-software"]);
      expect(encoder.acceleration).toMatchObject({
        decoder: "software",
        decoders: ["hardware", "software"],
        encoder: "software",
      });
    } finally {
      encoder.close();
    }
  });

  it("舊實例關閉後才觸發的 error 回呼不影響新實例，且 close() 不淘汰或重試", async () => {
    const model = await testSourceModel();
    const { codecs, decoderStarted, decoderControls } = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software", "no-preference"],
    });
    const encoder = new SlotEncoder(model, target, codecs);
    try {
      await encoder.encode(0);
      // 跳段使第 0 個解碼實例關閉並開啟新的硬體解碼實例。
      await encoder.encode(0);
      expect(decoderControls).toHaveLength(2);
      // 已關閉的舊實例晚到觸發 error 回呼，不可影響新實例或淘汰硬體設定。
      decoderControls[0]!.emitError(
        new DOMException("late error from closed decoder", "EncodingError"),
      );
      await encoder.encode(1);
      await encoder.encode(0);
      expect(decoderStarted).toEqual([
        "prefer-hardware",
        "prefer-hardware",
        "prefer-hardware",
      ]);
      expect(encoder.acceleration).toMatchObject({
        decoder: "hardware",
        decoders: ["hardware"],
      });
    } finally {
      encoder.close();
    }

    // SlotEncoder.close() 後觸發 error 也不淘汰設定或重試。
    const closing = fakeCodecs({
      decoderAccels: ["prefer-hardware", "prefer-software"],
      onDecoderOutput: (accel, outputs, emitError) => {
        if (accel === "prefer-hardware" && outputs === 1) {
          closingEnc.close();
          emitError(new DOMException("after close", "EncodingError"));
        }
      },
    });
    const closingEnc = new SlotEncoder(model, target, closing.codecs);
    await expect(closingEnc.encode(0)).rejects.toThrow("transcode-closed");
    expect(closing.decoderStarted).toEqual(["prefer-hardware"]);
    expect(closingEnc.acceleration).toMatchObject({
      decoder: "hardware",
      decoders: ["hardware"],
    });
  });
});
