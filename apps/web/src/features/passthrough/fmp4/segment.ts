/**
 * Media segment（`moof` ＋ `mdat`，一軌一個 `traf`）。
 *
 * `tfdt` = 第一個 sample 的輸出 DTS ＋ O（封裝位移，附錄 B §3）；`trun` 每個 sample 都寫
 * duration、size、flags 與有號的 composition offset（`PTS − DTS`，version 1）。
 */
import { box, ByteWriter, concat, fullBox, type Bytes } from "./boxes";
import { TRACK_ID } from "./init";

export interface MuxSample {
  /** 輸出 DTS／PTS（tick，尚未加 O）。 */
  dts: number;
  pts: number;
  duration: number;
  key: boolean;
  data: Uint8Array;
}

const TRUN_FLAGS = 0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800;
/** `sample_depends_on = 2`（不依賴其他畫面）。 */
const SYNC_FLAGS = 0x02000000;
/** `sample_depends_on = 1`、`sample_is_non_sync_sample = 1`。 */
const NON_SYNC_FLAGS = 0x01010000;

/** 封裝後的片段大小（不必先封裝就能算，供片段表切段用）。 */
export function mediaSegmentBytes(
  sampleCount: number,
  payloadBytes: number,
): number {
  return 96 + 16 * sampleCount + payloadBytes;
}

export function mediaSegment(
  sequence: number,
  samples: readonly MuxSample[],
  offsetTicks: number,
): Bytes {
  if (samples.length === 0) throw new RangeError("片段不可為空");
  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.dts !== samples[i - 1]!.dts + samples[i - 1]!.duration)
      throw new RangeError("片段內 DTS 不連續");
  }
  const payload = samples.reduce((sum, s) => sum + s.data.byteLength, 0);
  const moofSize = mediaSegmentBytes(samples.length, 0) - 8;
  const trun = new ByteWriter().u32(samples.length).u32(moofSize + 8);
  for (const s of samples) {
    trun
      .u32(s.duration)
      .u32(s.data.byteLength)
      .u32(s.key ? SYNC_FLAGS : NON_SYNC_FLAGS)
      .i32(s.pts - s.dts);
  }
  const moof = box(
    "moof",
    fullBox("mfhd", 0, 0, new ByteWriter().u32(sequence).bytes()),
    box(
      "traf",
      fullBox("tfhd", 0, 0x020000, new ByteWriter().u32(TRACK_ID).bytes()),
      fullBox(
        "tfdt",
        1,
        0,
        new ByteWriter().u64(samples[0]!.dts + offsetTicks).bytes(),
      ),
      fullBox("trun", 1, TRUN_FLAGS, trun.bytes()),
    ),
  );
  if (moof.byteLength !== moofSize) throw new Error("moof 大小計算錯誤");
  const mdat = new ByteWriter().u32(8 + payload).ascii("mdat");
  for (const s of samples) mdat.raw(s.data);
  return concat(moof, mdat.bytes());
}
