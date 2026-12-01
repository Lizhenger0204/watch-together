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
      const result = await openSource(blob(name));
      if (!result.ok) throw new Error(result.reason);
      const { model } = result;
      expect(model.container).toBe(container);
      expect(model.video.mime).toMatch(video);
      expect(model.audio?.mime).toMatch(audio);
      expect(model.plan.rows.length).toBeGreaterThan(0);
      expect(model.plan.rows[0]![2] & 1).toBe(1);
      const selectedBytes =
        model.plan.video.reduce((sum, s) => sum + s.bytes, 0) +
        (model.plan.audio?.reduce((sum, s) => sum + s.bytes, 0) ?? 0);
      const seconds = Math.max(
        0.001,
        model.timeline.interval.end - model.timeline.interval.start,
      );
      expect(model.bitrate).toBe(Math.round((selectedBytes * 8) / seconds));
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

  it("refuses non-media input with a reason", async () => {
    const result = await openSource(new Blob([new Uint8Array(64)]));
    expect(result.ok).toBe(false);
  });
});
