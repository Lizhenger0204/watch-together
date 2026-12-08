import { describe, expect, test } from "vitest";
import {
  DEFAULT_QUALITY,
  HIGH_RESOLUTION_HINT_ABOVE_HEIGHT,
  MAINTAIN_RESOLUTION_ABOVE_HEIGHT,
  QUALITY_LEVEL_QP,
  RELAY_MAX_BITRATE,
  SOURCE_BITRATE_FALLBACK,
  SOURCE_BITRATE_MAX,
  bitrateForLevel,
  estimateSourceBitrate,
  minBitrateForHeight,
  parseStoredQuality,
  qualitySchema,
  relayEncodingTarget,
  resolveQuality,
  safeTranscodeVideoBps,
  sameQuality,
  sentVideoHeight,
  transcodeQualityLevel,
  videoEncodingPolicy,
} from "../src";

describe("畫質檔位（streaming.md §2，T-151）", () => {
  test("預設畫質是合法檔位：1080P、標準畫質、30 FPS", () => {
    expect(qualitySchema.parse(DEFAULT_QUALITY)).toEqual({
      height: 1080,
      level: "standard",
      fps: 30,
    });
  });

  test("qualitySchema 接受四級畫質與原片，拒絕舊 bitrate 格式與非檔位值", () => {
    for (const quality of [
      { height: 720, level: "low", fps: 24 },
      { height: 1440, level: "high", fps: 30 },
      { height: 2160, level: "ultra", fps: 60 },
      { height: "source", level: "source", fps: "source" },
    ]) {
      expect(qualitySchema.parse(quality)).toEqual(quality);
    }

    expect(
      qualitySchema.safeParse({ height: 1080, bitrate: 8_000_000, fps: 30 })
        .success,
    ).toBe(false);
    expect(
      qualitySchema.safeParse({ height: 1200, level: "standard", fps: 30 })
        .success,
    ).toBe(false);
    expect(
      qualitySchema.safeParse({ height: 1080, level: "extreme", fps: 30 })
        .success,
    ).toBe(false);
    expect(
      qualitySchema.safeParse({ ...DEFAULT_QUALITY, extra: true }).success,
    ).toBe(false);
  });

  test("四級 QP 由低到高畫質遞減（數字越小畫質越高）", () => {
    expect(QUALITY_LEVEL_QP.low).toBeGreaterThan(QUALITY_LEVEL_QP.standard);
    expect(QUALITY_LEVEL_QP.standard).toBeGreaterThan(QUALITY_LEVEL_QP.high);
    expect(QUALITY_LEVEL_QP.high).toBeGreaterThan(QUALITY_LEVEL_QP.ultra);
    expect(transcodeQualityLevel("source")).toBe("ultra");
    expect(transcodeQualityLevel("standard")).toBe("standard");
  });

  test("第三層保底下限符合使用者決定：720P ≥ 1、1080P ≥ 3、2K ≥ 6、4K ≥ 9 Mbps", () => {
    expect(minBitrateForHeight(720)).toBe(1_000_000);
    expect(minBitrateForHeight(900)).toBe(2_000_000);
    expect(minBitrateForHeight(1080)).toBe(3_000_000);
    expect(minBitrateForHeight(1440)).toBe(6_000_000);
    expect(minBitrateForHeight(2160)).toBe(9_000_000);
    // 所有解析度與等級換算的目標都不低於保底下限
    for (const h of [720, 900, 1080, 1440, 2160]) {
      const floor = minBitrateForHeight(h);
      const levels = ["low", "standard", "high", "ultra"] as const;
      let prev = 0;
      for (const level of levels) {
        const bps = bitrateForLevel(h, level);
        expect(bps).toBeGreaterThanOrEqual(floor);
        expect(bps).toBeGreaterThan(prev);
        prev = bps;
      }
    }
  });

  test("resolveQuality 依解析度與畫質等級換算第三層參數", () => {
    expect(
      resolveQuality({ height: 1080, level: "standard", fps: 30 }, 40e6, 2160),
    ).toEqual({
      targetHeight: 1080,
      maxBitrate: 8_000_000,
      minBitrate: 3_000_000,
      maxFramerate: 30,
    });
    expect(
      resolveQuality({ height: 720, level: "low", fps: 60 }, 40e6, 2160),
    ).toEqual({
      targetHeight: 720,
      maxBitrate: 2_000_000,
      minBitrate: 1_000_000,
      maxFramerate: 60,
    });
    expect(
      resolveQuality({ height: 1440, level: "high", fps: 30 }, 40e6, 2160),
    ).toEqual({
      targetHeight: 1440,
      maxBitrate: 20_000_000,
      minBitrate: 6_000_000,
      maxFramerate: 30,
    });
    expect(
      resolveQuality({ height: 2160, level: "ultra", fps: 60 }, 40e6, 2160),
    ).toEqual({
      targetHeight: 2160,
      maxBitrate: 45_000_000,
      minBitrate: 9_000_000,
      maxFramerate: 60,
    });
  });

  test("原片解析度與原片等級：依片源高度與位元率解析，且不低於下限", () => {
    expect(
      resolveQuality({ height: "source", level: "high", fps: 30 }, null, 2160),
    ).toEqual({
      targetHeight: null,
      maxBitrate: 32_000_000,
      minBitrate: 9_000_000,
      maxFramerate: 30,
    });
    const q = { height: 2160, level: "source", fps: "source" } as const;
    expect(resolveQuality(q, 5_000_000, 2160)).toEqual({
      targetHeight: 2160,
      maxBitrate: 9_000_000,
      minBitrate: 9_000_000,
      maxFramerate: null,
    });
    expect(resolveQuality(q, 80_000_000, 2160).maxBitrate).toBe(
      SOURCE_BITRATE_MAX,
    );
    expect(resolveQuality(q, null, 2160).maxBitrate).toBe(
      SOURCE_BITRATE_FALLBACK,
    );
  });

  test("safeTranscodeVideoBps 同時受上傳預算與解析度封頂限制", () => {
    // 100 Mbps 上傳，1080P 封頂 25 Mbps
    expect(safeTranscodeVideoBps(100e6, 1080, 128_000)).toBe(25_000_000);
    // 20 Mbps 上傳，預算約 10.18M 扣音軌
    const cap20m = safeTranscodeVideoBps(20e6, 1080, 128_000);
    expect(cap20m).toBeGreaterThan(9_000_000);
    expect(cap20m).toBeLessThan(11_000_000);
    // 100 Mbps 上傳，4K 封頂 50 Mbps
    expect(safeTranscodeVideoBps(100e6, 2160, 128_000)).toBe(50_000_000);
  });

  test("relayEncodingTarget 把上限與下限都夾在 8 Mbps 以內", () => {
    const t4k = resolveQuality(
      { height: 2160, level: "high", fps: 30 },
      null,
      2160,
    );
    expect(relayEncodingTarget(t4k)).toEqual({
      targetHeight: 2160,
      maxBitrate: RELAY_MAX_BITRATE,
      minBitrate: RELAY_MAX_BITRATE,
      maxFramerate: 30,
    });
  });

  test("sentVideoHeight 與 videoEncodingPolicy：縮放與降級策略（ADR 0004 D3）", () => {
    expect(MAINTAIN_RESOLUTION_ABOVE_HEIGHT).toBe(1080);
    expect(HIGH_RESOLUTION_HINT_ABOVE_HEIGHT).toBe(1440);
    expect(sentVideoHeight(1608, 2160)).toBe(1608);
    expect(videoEncodingPolicy(1608, 2160)).toEqual({
      scaleResolutionDownBy: 1,
      degradationPreference: "maintain-resolution",
    });
    expect(videoEncodingPolicy(2160, 1080)).toEqual({
      scaleResolutionDownBy: 2,
      degradationPreference: "maintain-framerate",
    });
    expect(sentVideoHeight(0, null)).toBe(0);
  });

  test("由檔案大小與片長估計原片位元率", () => {
    expect(estimateSourceBitrate(1_073_741_824, 6000)).toBe(1_431_656);
    expect(estimateSourceBitrate(1000, 0)).toBeNull();
    expect(estimateSourceBitrate(1000, Number.NaN)).toBeNull();
    expect(estimateSourceBitrate(0, 10)).toBeNull();
  });

  test("比較兩個畫質與讀取舊房間儲存格式", () => {
    expect(sameQuality(DEFAULT_QUALITY, { ...DEFAULT_QUALITY })).toBe(true);
    expect(
      sameQuality(DEFAULT_QUALITY, { ...DEFAULT_QUALITY, level: "high" }),
    ).toBe(false);
    expect(parseStoredQuality("standard")).toEqual(DEFAULT_QUALITY);
    expect(
      parseStoredQuality({ height: 1080, bitrate: 8_000_000, fps: 30 }),
    ).toEqual(DEFAULT_QUALITY);
    const stored = { height: 720, level: "source", fps: 24 };
    expect(parseStoredQuality(stored)).toEqual(stored);
  });
});
