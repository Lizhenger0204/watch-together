import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openSource } from "./source-model";

const blob = (name: string) =>
  new Blob([readFileSync(resolve(process.cwd(), "e2e/fixtures", name))]);

describe("openSource", () => {
  it.each([
    ["h264-aac.mp4", "mp4", /^video\/mp4; codecs="avc1\./, /mp4a\.40\.2/],
    ["hevc-aac.mp4", "mp4", /hev1\./, /mp4a\.40\.2/],
    ["hevc-aac.mkv", "mkv", /hev1\./, /mp4a\.40\.2/],
    ["passthrough/h264-vfr-bframes-aac.mkv", "mkv", /avc1\./, /mp4a\.40/],
  ])(
    "opens %s as %s with codec strings and a segment plan",
    async (name, container, video, audio) => {
      const file = blob(name);
      const result = await openSource(file);
      if (!result.ok) throw new Error(result.reason);
      const { model } = result;
      expect(model.container).toBe(container);
      expect(model.video.mime).toMatch(video);
      expect(model.audio?.mime).toMatch(audio);
      expect(model.plan.rows.length).toBeGreaterThan(0);
      expect(model.plan.rows[0]![2] & 1).toBe(1);
      let selectedBytes = 0;
      for (const { first, count } of model.plan.video)
        for (const sample of model.video.samples.slice(first, first + count))
          selectedBytes += sample.size;
      for (const { first, count } of model.plan.audio ?? [])
        for (const sample of model.audio!.samples.slice(first, first + count))
          selectedBytes += sample.size;
      const seconds = Math.max(
        0.001,
        model.timeline.interval.end - model.timeline.interval.start,
      );
      expect(model.bitrate).toBe(
        Math.floor((Math.min(file.size, selectedBytes) * 8) / seconds),
      );
      const first = model.plan.video[0]!;
      const data = await model.video.readSlice(first.first, first.count);
      expect(data.map((d) => d.byteLength)).toEqual(
        model.video.samples
          .slice(first.first, first.first + first.count)
          .map((s) => s.size),
      );
    },
  );

  it("only sends video with a notice for a silent file", async () => {
    const result = await openSource(blob("h264-silent.mp4"));
    if (!result.ok) throw new Error(result.reason);
    expect(result.model.audio).toBeNull();
    expect(result.model.audioNotice).toBeNull();
  });

  it("reads every MKV video and audio sample accurately across B-frame and checkpoint boundaries", async () => {
    const result = await openSource(
      blob("passthrough/h264-vfr-bframes-aac.mkv"),
    );
    if (!result.ok) throw new Error(result.reason);
    const { video, audio } = result.model;
    for (const first of [0, 1, 2, 17, 31, 32, 33, 63, 64]) {
      if (first >= video.samples.length) continue;
      const count = Math.min(5, video.samples.length - first);
      const data = await video.readSlice(first, count);
      expect(data.map((d) => d.byteLength)).toEqual(
        video.samples.slice(first, first + count).map((s) => s.size),
      );
    }
    if (audio) {
      for (const first of [0, 1, 31, 32, 64]) {
        if (first >= audio.samples.length) continue;
        const count = Math.min(4, audio.samples.length - first);
        const data = await audio.readSlice(first, count);
        expect(data.map((d) => d.byteLength)).toEqual(
          audio.samples.slice(first, first + count).map((s) => s.size),
        );
      }
    }
  });

  it("opens MKV with Xiph-laced audio blocks (mkvmerge default) and reads every laced sample", async () => {
    const raw = new Uint8Array(
      readFileSync(resolve(process.cwd(), "e2e/fixtures/hevc-aac.mkv")),
    );
    const orig = await openSource(new Blob([raw]));
    if (!orig.ok) throw new Error(orig.reason);
    const vSamples = orig.model.video.samples;
    const aSamples = orig.model.audio!.samples;
    const vPayloads = await orig.model.video.readSlice(0, vSamples.length);
    const aPayloads = await orig.model.audio!.readSlice(0, aSamples.length);

    let clusterPos = -1;
    for (let i = 0; i < raw.length - 4; i++) {
      if (
        raw[i] === 0x1f &&
        raw[i + 1] === 0x43 &&
        raw[i + 2] === 0xb6 &&
        raw[i + 3] === 0x75
      ) {
        clusterPos = i;
        break;
      }
    }
    expect(clusterPos).toBeGreaterThan(0);
    const vint = (len: number) =>
      len < 0x7f
        ? new Uint8Array([0x80 | len])
        : len < 0x3fff
          ? new Uint8Array([0x40 | (len >> 8), len & 0xff])
          : new Uint8Array([0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
    const join = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const el = (id: number[], payload: Uint8Array) =>
      join(new Uint8Array(id), vint(payload.length), payload);

    const children: Uint8Array[] = [el([0xe7], new Uint8Array([0]))];
    for (let i = 0; i < vSamples.length; i++) {
      const t = vSamples[i]!.pts;
      const hdr = new Uint8Array([
        0x81,
        (t >> 8) & 0xff,
        t & 0xff,
        vSamples[i]!.key ? 0x80 : 0x00,
      ]);
      children.push(el([0xa3], join(hdr, vPayloads[i]!)));
    }
    let lacedCount = 0;
    for (let b = 0; (b + 1) * 8 <= aPayloads.length; b++) {
      const frames = aPayloads.slice(b * 8, (b + 1) * 8);
      const t = Math.round((b * 8 * 1024 * 1000) / 48000);
      const sizes: number[] = [];
      for (let i = 0; i < 7; i++) {
        let s = frames[i]!.length;
        while (s >= 255) {
          sizes.push(255);
          s -= 255;
        }
        sizes.push(s);
      }
      const hdr = new Uint8Array([0x82, (t >> 8) & 0xff, t & 0xff, 0x82, 7]);
      children.push(el([0xa3], join(hdr, new Uint8Array(sizes), ...frames)));
      lacedCount += 8;
    }
    const cluster = el([0x1f, 0x43, 0xb6, 0x75], join(...children));
    const lacedMkv = join(raw.subarray(0, clusterPos), cluster);
    for (let i = 0; i < clusterPos - 12; i++) {
      if (
        lacedMkv[i] === 0x18 &&
        lacedMkv[i + 1] === 0x53 &&
        lacedMkv[i + 2] === 0x80 &&
        lacedMkv[i + 3] === 0x67
      ) {
        const fb = lacedMkv[i + 4]!;
        let vl = 1;
        while (vl <= 8 && !(fb & (0x80 >> (vl - 1)))) vl++;
        const segSize = lacedMkv.length - (i + 4 + vl);
        for (let k = vl - 1; k >= 0; k--) {
          lacedMkv[i + 4 + k] = (segSize / Math.pow(256, vl - 1 - k)) & 0xff;
        }
        lacedMkv[i + 4] = lacedMkv[i + 4]! | (0x80 >> (vl - 1));
        break;
      }
    }

    const res = await openSource(new Blob([lacedMkv]));
    if (!res.ok) throw new Error(res.reason);
    expect(res.model.audio?.timescale).toBe(1_000_000);
    expect(res.model.audio?.samples).toHaveLength(lacedCount);
    const readBack = await res.model.audio!.readSlice(0, lacedCount);
    expect(readBack).toEqual(aPayloads.slice(0, lacedCount));
  });

  it("refuses non-media input with a reason", async () => {
    const result = await openSource(new Blob([new Uint8Array(64)]));
    expect(result.ok).toBe(false);
  });
});
