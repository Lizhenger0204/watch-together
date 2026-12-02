import { describe, expect, it } from "vitest";
import type { SourceModel } from "./source-model";
import { sourceFrameRate } from "./source-cadence";
import { source } from "./peer-session.fixtures";
import { belowSource } from "./source-quality";

function fakeModel(height: number, bitrate: number, fps = 30): SourceModel {
  return {
    video: { entry: { kind: "video", height }, frameRate: fps },
    bitrate,
  } as unknown as SourceModel;
}

describe("belowSource", () => {
  it.each([
    [60, 24, true],
    [60, 60, false],
    [24000 / 1001, 24, false],
    [60, null, false],
  ])(
    "判斷片源 %s FPS、房間 %s FPS 是否需要轉碼",
    (fps, maxFramerate, expected) => {
      expect(
        belowSource(fakeModel(1080, 12_000_000, fps), {
          targetHeight: null,
          maxBitrate: 12_000_000,
          sourceBitrate: true,
          maxFramerate,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ["60p1", 60, true],
    ["60", 60, false],
    ["23p976", 24, false],
  ])(
    "用 MKV %s 的實際時間戳精度和 %s FPS 檔位比較",
    async (label, maxFramerate, expected) => {
      const { model } = await source(`passthrough/h264-fps-${label}.mkv`);
      expect(
        belowSource(model, {
          targetHeight: null,
          maxBitrate: 8_000_000,
          maxFramerate,
        }),
      ).toBe(expected);
      expect(
        belowSource(model, {
          targetHeight: null,
          maxBitrate: 8_000_000,
          maxFramerate: null,
        }),
      ).toBe(false);
    },
  );

  it("MKV 沒有 DefaultDuration 時，整段毫秒時間戳仍辨識出 60.1 FPS", () => {
    const timescale = 1000;
    const samples = Array.from({ length: 181 }, (_, i) => ({
      pts: Math.round((i * timescale) / 60.1),
      dts: i * 17,
      duration: 17,
      size: 1,
      key: i === 0,
    }));
    expect(
      sourceFrameRate(
        { timescale, samples },
        { timestampScaleNs: 1e6, defaultDurationNs: null },
      ),
    ).toBeGreaterThan(60);
  });

  it("does not treat source bitrate preset as belowSource even above 50 Mbps cap", () => {
    const remux = fakeModel(2160, 65_000_000);
    expect(
      belowSource(remux, {
        targetHeight: null,
        maxBitrate: 50_000_000,
        sourceBitrate: true,
      }),
    ).toBe(false);
    // 解析度明確低於片源時仍判定低於片源。
    expect(
      belowSource(remux, {
        targetHeight: 1080,
        maxBitrate: 50_000_000,
        sourceBitrate: true,
      }),
    ).toBe(true);
  });

  it("treats explicit numeric bitrate below source as belowSource", () => {
    const hevc37m = fakeModel(2160, 37_000_000);
    expect(
      belowSource(hevc37m, {
        targetHeight: 2160,
        maxBitrate: 36_000_000,
        sourceBitrate: false,
      }),
    ).toBe(true);
    expect(
      belowSource(hevc37m, {
        targetHeight: 2160,
        maxBitrate: 40_000_000,
        sourceBitrate: false,
      }),
    ).toBe(false);
  });
});
