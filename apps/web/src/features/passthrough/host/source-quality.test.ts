import { describe, expect, it } from "vitest";
import { openSource, type SourceModel } from "./source-model";
import { sourceFrameRate } from "./source-cadence";
import { fixture, source } from "./peer-session.fixtures";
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

  it.each(["缺少", "宣告為 60 FPS"])(
    "31 格的 60.1 FPS MKV 的 DefaultDuration %s，60 FPS 檔位先試轉碼",
    async (declaration) => {
      const bytes = new Uint8Array(
        await fixture("passthrough/h264-fps-60p1-short.mkv").arrayBuffer(),
      );
      const field = bytes.findIndex(
        (b, i) => b === 0x23 && bytes[i + 1] === 0xe3 && bytes[i + 2] === 0x83,
      );
      expect(field).toBeGreaterThanOrEqual(0);
      expect(bytes[field + 3]).toBe(0x83);
      // 只換等長的欄位，保留索引、影格與時間戳。
      if (declaration === "缺少") bytes.set([0xec, 0x85, 0, 0, 0, 0, 0], field);
      else {
        const period = Math.floor(1e9 / 60);
        bytes.set([period >>> 16, period >>> 8, period], field + 4);
      }
      const opened = await openSource(new Blob([bytes]));
      if (!opened.ok) throw new Error(opened.reason);
      expect(opened.model.video.samples).toHaveLength(31);
      expect(
        belowSource(opened.model, {
          targetHeight: null,
          maxBitrate: 8_000_000,
          maxFramerate: 60,
        }),
      ).toBe(true);
    },
  );

  it.each([
    [13, 60.1, true],
    [19, 60.1, true],
    [181, 60, false],
  ])(
    "%i 格的 %s FPS MKV 宣告為 60 FPS 時，驗證能否套用宣告值",
    (length, fps, expected) => {
      const timescale = 1000;
      for (const offsetMs of [0, 0.25, 0.75]) {
        const samples = Array.from({ length }, (_, i) => {
          const pts = Math.round(offsetMs + (i * timescale) / fps);
          return { pts, dts: pts, duration: 17, size: 1, key: i === 0 };
        });
        const frameRate = sourceFrameRate(
          { timescale, samples },
          {
            timestampScaleNs: 1e6,
            defaultDurationNs: Math.floor(1e9 / 60),
            samples: samples.map(({ pts }) => ({ pts, timestampAnchor: true })),
          },
        );
        expect(
          belowSource(fakeModel(1080, 8_000_000, frameRate), {
            targetHeight: null,
            maxBitrate: 8_000_000,
            maxFramerate: 60,
          }),
          `起始偏移 ${offsetMs} ms`,
        ).toBe(expected);
      }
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
        {
          timestampScaleNs: 1e6,
          defaultDurationNs: null,
          samples: samples.map(({ pts }) => ({ pts, timestampAnchor: true })),
        },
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
