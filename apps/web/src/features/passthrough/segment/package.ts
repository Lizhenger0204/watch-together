/**
 * 依片段表把某一軌的第 `index` 段封裝成 fMP4 位元組（確定性，附錄 F §2）。
 * 序號 `mfhd.sequence_number = index + 1`；`tfdt` 加上整數秒的封裝位移 O。
 */
import { mediaSegment, type MuxSample } from "../fmp4/segment";
import type { TimedSample } from "../timeline/types";
import type { TrackSlice } from "./segtable";

export async function packageSlice(
  index: number,
  slice: TrackSlice,
  samples: readonly TimedSample[],
  timescale: number,
  offsetSeconds: number,
  readSample: (sampleIndex: number) => Promise<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (slice.count === 0) throw new RangeError("這個時段沒有 sample");
  const mux: MuxSample[] = [];
  for (let i = slice.first; i < slice.first + slice.count; i++) {
    const s = samples[i]!;
    const data = await readSample(i);
    if (data.byteLength !== s.size)
      throw new RangeError("sample 大小與樣本表不符");
    mux.push({
      dts: s.dts,
      pts: s.pts,
      duration: s.duration,
      key: s.key,
      data,
    });
  }
  const out = mediaSegment(index + 1, mux, offsetSeconds * timescale);
  if (out.byteLength !== slice.bytes) throw new Error("片段大小與片段表不符");
  return out;
}

/** SHA-256 小塊雜湊（附錄 D §5、F §4 `seg.tracks[].pieces`）。 */
export async function pieceHashes(
  segment: Uint8Array<ArrayBuffer>,
  pieceBytes: number,
): Promise<string[]> {
  const out: string[] = [];
  for (let offset = 0; offset < segment.byteLength; offset += pieceBytes) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      segment.subarray(
        offset,
        Math.min(segment.byteLength, offset + pieceBytes),
      ),
    );
    out.push(
      [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    );
  }
  return out;
}
