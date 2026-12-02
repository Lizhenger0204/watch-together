import { describe, expect, it } from "vitest";
import type { SourceModel } from "./source-model";
import { belowSource } from "./source-quality";

function fakeModel(height: number, bitrate: number, fps = 30): SourceModel {
  return {
    video: { entry: { kind: "video", height }, frameSeconds: 1 / fps },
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

  it("treats explicit numeric bitrate below 90% of source as belowSource", () => {
    const hevc37m = fakeModel(2160, 37_000_000);
    expect(
      belowSource(hevc37m, {
        targetHeight: 2160,
        maxBitrate: 25_000_000,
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
