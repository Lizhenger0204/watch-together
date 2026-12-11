import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALL_FORMATS,
  BufferSource,
  EncodedPacketSink,
  Input,
} from "mediabunny";
import { describe, expect, it } from "vitest";
import {
  aacCodecString,
  avcCodecString,
  hevcCodecString,
} from "./codec-string";
import { initSegment } from "./init";
import { opusHeadToDops } from "./sample-entry";
import { mediaSegment, mediaSegmentBytes, type MuxSample } from "./segment";

const fixture = (name: string) =>
  readFileSync(resolve(process.cwd(), "e2e/fixtures", name));

async function readTrack(bytes: Uint8Array, kind: "video" | "audio") {
  const input = new Input({
    source: new BufferSource(bytes),
    formats: ALL_FORMATS,
  });
  const track =
    kind === "video"
      ? await input.getPrimaryVideoTrack()
      : await input.getPrimaryAudioTrack();
  if (!track) throw new Error(`no ${kind} track`);
  const packets = [];
  for await (const packet of new EncodedPacketSink(track).packets())
    packets.push(packet);
  return { track, packets, config: await track.getDecoderConfig() };
}

describe("fMP4 muxer", () => {
  it("round-trips H.264 samples through mediabunny with the same timestamps, flags and bytes", async () => {
    const source = await readTrack(fixture("h264-aac.mp4"), "video");
    const config = source.config as VideoDecoderConfig;
    const description = new Uint8Array(config.description as ArrayBuffer);
    const timescale = 90000;
    const packets = source.packets.slice(0, 30);
    // 以 PTS 排序後的值當 DTS（測試片沒有 B 幀），測封裝本身。
    const samples: MuxSample[] = packets.map((p, i) => ({
      dts:
        Math.round(packets[0]!.timestamp * timescale) +
        i * Math.round(p.duration * timescale),
      pts: Math.round(p.timestamp * timescale),
      duration: Math.round(p.duration * timescale),
      key: p.type === "key",
      data: p.data,
    }));
    const init = initSegment(
      {
        kind: "video",
        format: "avc1",
        width: config.codedWidth!,
        height: config.codedHeight!,
        config: description,
      },
      timescale,
    );
    const segment = mediaSegment(1, samples, 0);
    expect(segment.byteLength).toBe(
      mediaSegmentBytes(
        samples.length,
        samples.reduce((s, x) => s + x.data.byteLength, 0),
      ),
    );
    const file = new Uint8Array([...init, ...segment]);
    const back = await readTrack(file, "video");
    expect(back.packets).toHaveLength(samples.length);
    for (const [i, packet] of back.packets.entries()) {
      expect(packet.timestamp).toBeCloseTo(samples[i]!.pts / timescale, 6);
      expect(packet.type).toBe(samples[i]!.key ? "key" : "delta");
      expect(packet.data).toEqual(samples[i]!.data);
    }
    expect((back.config as VideoDecoderConfig).codec).toBe(config.codec);
    expect(avcCodecString(description)).toBe(config.codec.toLowerCase());
  });

  it("writes AAC with an esds that mediabunny decodes to the same codec string", async () => {
    const source = await readTrack(fixture("h264-aac.mp4"), "audio");
    const config = source.config as AudioDecoderConfig;
    const asc = new Uint8Array(config.description as ArrayBuffer);
    const init = initSegment(
      {
        kind: "audio",
        format: "aac",
        channels: config.numberOfChannels,
        sampleRate: config.sampleRate,
        audioSpecificConfig: asc,
      },
      config.sampleRate,
    );
    const samples: MuxSample[] = source.packets.slice(0, 10).map((p, i) => ({
      dts: i * 1024,
      pts: i * 1024,
      duration: 1024,
      key: true,
      data: p.data,
    }));
    const back = await readTrack(
      new Uint8Array([...init, ...mediaSegment(1, samples, 0)]),
      "audio",
    );
    expect((back.config as AudioDecoderConfig).codec).toBe(aacCodecString(asc));
    expect(back.packets.map((p) => p.timestamp)).toEqual(
      samples.map((s) => s.pts / config.sampleRate),
    );
  });

  it("is deterministic and applies the packaging offset to tfdt only", () => {
    const samples: MuxSample[] = [
      {
        dts: -40,
        pts: 0,
        duration: 40,
        key: true,
        data: Uint8Array.of(1, 2, 3),
      },
      { dts: 0, pts: 80, duration: 40, key: false, data: Uint8Array.of(4) },
      { dts: 40, pts: 40, duration: 40, key: false, data: Uint8Array.of(5) },
    ];
    const a = mediaSegment(7, samples, 1000);
    const b = mediaSegment(7, samples, 1000);
    expect(a).toEqual(b);
    const view = new DataView(a.buffer);
    // moof(8) mfhd(16) traf(8) tfhd(16) → tfdt at 48: size, type, ver/flags, u64.
    expect(String.fromCharCode(...a.subarray(52, 56))).toBe("tfdt");
    expect(Number(view.getBigUint64(60))).toBe(960);
    // trun 第一個 sample 的 composition offset = PTS − DTS = 40。
    expect(view.getInt32(68 + 20 + 12)).toBe(40);
    // 第二個 = 80，第三個 = 0。
    expect(view.getInt32(68 + 20 + 28)).toBe(80);
    expect(view.getInt32(68 + 20 + 44)).toBe(0);
    expect(() => mediaSegment(1, [samples[0]!, samples[2]!], 0)).toThrow(
      "DTS 不連續",
    );
  });

  it("converts OpusHead to big-endian dOps", () => {
    const head = Uint8Array.of(
      ...[..."OpusHead"].map((c) => c.charCodeAt(0)),
      1,
      2,
      0x38,
      0x01,
      0x80,
      0xbb,
      0,
      0,
      0,
      0,
      0,
    );
    const dops = opusHeadToDops(head);
    expect(
      [...dops.subarray(4, 8)].map((c) => String.fromCharCode(c)).join(""),
    ).toBe("dOps");
    expect([...dops.subarray(8)]).toEqual([
      0, 2, 0x01, 0x38, 0, 0, 0xbb, 0x80, 0, 0, 0,
    ]);
  });

  it("builds HEVC codec strings with reversed compatibility flags", () => {
    // Main profile, compat flags 0x60000000 → reversed 0x6, level 93, constraint 0xB0.
    const hvcC = Uint8Array.of(1, 0x01, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 93);
    expect(hevcCodecString(hvcC, "hev1")).toBe("hev1.1.6.L93.B0");
    expect(hevcCodecString(hvcC, "hvc1")).toBe("hvc1.1.6.L93.B0");
  });

  it("embeds nclx colr box in initSegment when video color info is provided", async () => {
    const source = await readTrack(fixture("h264-aac.mp4"), "video");
    const config = source.config as VideoDecoderConfig;
    const description = new Uint8Array(config.description as ArrayBuffer);
    const init = initSegment(
      {
        kind: "video",
        format: "avc1",
        width: config.codedWidth!,
        height: config.codedHeight!,
        config: description,
        color: { primaries: 1, transfer: 1, matrix: 1, fullRange: true },
      },
      90000,
    );
    const ascii = String.fromCharCode(...init);
    expect(ascii).toContain("colrnclx");
    const back = await readTrack(init, "video");
    expect((back.config as VideoDecoderConfig).colorSpace).toMatchObject({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: true,
    });
  });
});
