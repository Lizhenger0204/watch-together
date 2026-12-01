/**
 * 附錄 B §3 的時間軸驗收（Vitest 部分）：用真實檔案比對我們的輸出 PTS 與 mediabunny 的
 * `packet.timestamp`，並檢查入口、共同有效區間與停用條件。
 * 素材由 e2e/fixtures/passthrough/make-fixtures.sh 產生。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALL_FORMATS,
  BufferSource,
  EncodedPacketSink,
  Input,
  type EncodedPacket,
} from "mediabunny";
import { describe, expect, it } from "vitest";
import { analyzeMkv, analyzeMp4, nalLengthSize } from "./analyze";
import { parseMoov, readMoov, type Mp4TrackTable } from "./mp4-reader";

const load = (name: string) => {
  const path = name.startsWith("e2e:") ? name.slice(4) : `passthrough/${name}`;
  return new Uint8Array(
    readFileSync(resolve(process.cwd(), "e2e/fixtures", path)),
  );
};

async function mediabunnyPts(bytes: Uint8Array, kind: "video" | "audio") {
  const input = new Input({
    source: new BufferSource(bytes),
    formats: ALL_FORMATS,
  });
  const track =
    kind === "video"
      ? await input.getPrimaryVideoTrack()
      : await input.getPrimaryAudioTrack();
  const out: number[] = [];
  for await (const p of new EncodedPacketSink(track!).packets())
    out.push(p.timestamp);
  return out;
}

async function analyzeMp4File(bytes: Uint8Array) {
  const moov = await readMoov(
    async (s, e) => bytes.subarray(s, e),
    bytes.byteLength,
  );
  const tracks = parseMoov(moov);
  const video = tracks.find((t) => t.handler === "vide")!;
  const audio = tracks.find((t) => t.handler === "soun") ?? null;
  const codec = video.entry.format.startsWith("avc") ? "avc" : "hevc";
  const sampleData = async (i: number) => {
    const s = video.samples[i]!;
    return bytes.subarray(s.offset, s.offset + s.size);
  };
  const result = await analyzeMp4(
    {
      codec,
      lengthSize: nalLengthSize(codec, video.entry.config!.data),
      timescale: video.timescale,
      samples: video.samples,
      sampleData,
      edits: video.edits,
      movieTimescale: video.movieTimescale,
    },
    audio && {
      timescale: audio.timescale,
      samples: audio.samples,
      edits: audio.edits,
      frameTicks: audio.samples[0]!.duration!,
    },
    video.movieTimescale,
  );
  return { result, video, audio };
}

function sortedSeconds(ticks: number[], timescale: number) {
  return ticks.map((t) => t / timescale).sort((a, b) => a - b);
}

describe("MP4 timeline on real files", () => {
  for (const name of [
    "h264-vfr-bframes-aac.mp4",
    "e2e:h264-aac.mp4",
    "e2e:hevc-aac.mp4",
    "e2e:h264-2160p-aac.mp4",
  ]) {
    it(`matches mediabunny presentation timestamps for ${name}`, async () => {
      const bytes = load(name);
      const { result, video, audio } = await analyzeMp4File(bytes);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const ours = sortedSeconds(
        result.timeline.video.samples.map((s) => s.pts),
        video.timescale,
      );
      const theirs = (await mediabunnyPts(bytes, "video")).sort(
        (a, b) => a - b,
      );
      expect(ours.length).toBe(theirs.length);
      ours.forEach((t, i) => expect(t).toBeCloseTo(theirs[i]!, 4));
      if (audio && result.timeline.audio) {
        const a = sortedSeconds(
          result.timeline.audio.samples.map((s) => s.pts),
          audio.timescale,
        );
        const b = (await mediabunnyPts(bytes, "audio")).sort((x, y) => x - y);
        // mediabunny 會略過整段落在 edit 之外的 priming sample。
        const visible = a.filter((t) => t >= -1e-9 || b[0]! < 0);
        expect(visible.slice(-b.length).length).toBe(b.length);
        expect(visible.at(-1)!).toBeCloseTo(b.at(-1)!, 4);
      }
      for (const s of result.timeline.video.samples)
        expect(s.dts).toBeLessThanOrEqual(s.pts);
    });
  }

  it("keeps VFR + B-frame DTS strictly increasing and first frame at time 0", async () => {
    const { result, video } = await analyzeMp4File(
      load("h264-vfr-bframes-aac.mp4"),
    );
    if (!result.ok) throw new Error(result.reason);
    const { samples, entries } = result.timeline.video;
    expect(result.timeline.interval.start).toBeCloseTo(0, 6);
    expect(entries.length).toBe(3);
    for (let i = 1; i < samples.length; i++)
      expect(samples[i]!.dts).toBeGreaterThan(samples[i - 1]!.dts);
    expect(new Set(samples.map((s) => s.duration)).size).toBeGreaterThan(1);
    expect(video.samples.some((s) => s.cts !== s.dts)).toBe(true);
  });

  it("starts audio and common interval at the empty-edit offset when delay <= 1s", async () => {
    const { result } = await analyzeMp4File(load("h264-audio-delayed.mp4"));
    // 影像從 0、音訊從 ~0.5 秒（≤ 1 秒）：以共同區間起點裁齊，不停用原片直送。
    if (!result.ok) throw new Error(result.reason);
    expect(result.timeline.interval.start).toBeGreaterThan(0.45);
    expect(result.timeline.interval.start).toBeLessThan(0.55);
    expect(result.timeline.interval.audioStart).toBeCloseTo(
      result.timeline.interval.start,
      6,
    );
  });

  it("accepts an audio empty edit shorter than one frame and aligns start to E", async () => {
    const { result } = await analyzeMp4File(load("h264-audio-empty-edit.mp4"));
    if (!result.ok) throw new Error(result.reason);
    expect(result.timeline.interval.audioStart).toBeGreaterThan(0);
    expect(result.timeline.interval.audioStart).toBeLessThan(0.0214);
    expect(result.timeline.interval.start).toBeCloseTo(
      result.timeline.interval.audioStart!,
      6,
    );
  });

  it("trims common interval end when audio ends within 1 second before video", async () => {
    const { result } = await analyzeMp4File(load("h264-audio-short.mp4"));
    // 影像 3 秒、音訊 ~2.02 秒（差約 0.98 秒 ≤ 1 秒）：共同區間縮到音訊結尾。
    if (!result.ok) throw new Error(result.reason);
    expect(result.timeline.interval.end).toBeGreaterThan(1.95);
    expect(result.timeline.interval.end).toBeLessThan(2.1);
    expect(result.timeline.interval.audioEnd).toBeCloseTo(
      result.timeline.interval.end,
      6,
    );
  });

  it("never picks a CRA with RASL as an entry in open-GOP HEVC", async () => {
    const { result } = await analyzeMp4File(load("hevc-open-gop.mp4"));
    if (!result.ok) throw new Error(result.reason);
    expect(result.timeline.video.entries).toEqual([0]);
  });

  it("never picks an IDR_W_RADL that has RADL pictures as an entry", async () => {
    const bytes = load("hevc-radl.mp4");
    const { result, video } = await analyzeMp4File(bytes);
    if (!result.ok) throw new Error(result.reason);
    const keyCount = video.samples.filter((s) => s.key).length;
    expect(keyCount).toBeGreaterThan(1);
    // 每個帶 RADL 的 IDR 都被排除；只剩沒有前導畫面的入口。
    for (const e of result.timeline.video.entries) {
      const pts = result.timeline.video.samples[e]!.pts;
      const after = result.timeline.video.samples.slice(e + 1, e + 8);
      expect(after.every((s) => s.pts > pts)).toBe(true);
    }
    expect(result.timeline.video.entries.length).toBeLessThan(keyCount);
  });
});

describe("MKV timeline on real files", () => {
  it("derives DTS for VFR + B-frames and matches mediabunny PTS", async () => {
    const bytes = load("h264-vfr-bframes-aac.mkv");
    const input = new Input({
      source: new BufferSource(bytes),
      formats: ALL_FORMATS,
    });
    const track = (await input.getPrimaryVideoTrack())!;
    const config = (await track.getDecoderConfig())!;
    const packets: EncodedPacket[] = [];
    for await (const p of new EncodedPacketSink(track).packets())
      packets.push(p);
    const ticksPerMs = 1;
    const samples = packets.map((p) => ({
      dts: null,
      cts: Math.round(p.timestamp * 1000),
      duration: null,
      size: p.byteLength,
      key: p.type === "key",
    }));
    const result = await analyzeMkv(
      {
        codec: "avc",
        lengthSize: nalLengthSize(
          "avc",
          new Uint8Array(config.description as ArrayBuffer),
        ),
        timescale: 1000,
        samples,
        sampleData: async (i) => packets[i]!.data,
        defaultDuration: 33,
        ticksPerMs,
      },
      null,
    );
    if (!result.ok) throw new Error(result.reason);
    const s = result.timeline.video.samples;
    for (let i = 1; i < s.length; i++)
      expect(s[i]!.dts).toBe(s[i - 1]!.dts + s[i - 1]!.duration);
    for (const x of s) expect(x.dts).toBeLessThanOrEqual(x.pts);
    expect(result.timeline.video.entries.length).toBe(3);
  });
});

export type { Mp4TrackTable };
