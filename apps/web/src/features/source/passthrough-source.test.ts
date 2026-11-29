import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectHevcProfile } from "./hevc-header";
import { resolvePassthroughSource } from "./passthrough-source";

const FIXTURES_DIR = resolve(process.cwd(), "e2e/fixtures");
const blobOf = (name: string) =>
  new Blob([readFileSync(resolve(FIXTURES_DIR, name))]);
const bytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe("resolvePassthroughSource", () => {
  it("returns the original file when there is no Main 10 / 8-bit mismatch", async () => {
    const file = blobOf("hevc-aac.mp4");
    const source = await resolvePassthroughSource(file);
    expect(source).toEqual({
      blob: file,
      mismatchMain10On8Bit: false,
      headerFixed: false,
      fixUnavailableReason: null,
    });
  });

  it("returns the zero-copy fixed blob for a mismatched mp4 and mkv", async () => {
    for (const input of [
      "hevc-main10-8bit-malformed-aac.mp4",
      "hevc-main10-8bit-malformed-aac.mkv",
    ]) {
      const source = await resolvePassthroughSource(blobOf(input));
      expect(source.mismatchMain10On8Bit).toBe(true);
      expect(source.headerFixed).toBe(true);
      expect(source.fixUnavailableReason).toBeNull();
      const original = blobOf(input);
      expect(source.blob.size).toBe(original.size);
      expect(await bytes(source.blob)).not.toEqual(await bytes(original));
      const recheck = await inspectHevcProfile(source.blob);
      expect(recheck?.info.mismatchMain10On8Bit).toBe(false);
    }
  });

  it("falls back to the original file with a reason when the fix is unavailable", async () => {
    const file = blobOf("hevc-main10-8bit-malformed-aac.mp4");
    const source = await resolvePassthroughSource(
      file,
      async () =>
        ({
          container: "mp4",
          info: { mismatchMain10On8Bit: true },
        }) as never,
    );
    expect(source.blob).toBe(file);
    expect(source.headerFixed).toBe(false);
    expect(source.fixUnavailableReason).toEqual(expect.any(String));
  });
});
