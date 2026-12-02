/**
 * Matroska（MKV／WebM）單次串流 Cluster 掃描器（docs/specs/passthrough.md §3）。
 *
 * 只用固定大小的滑動緩衝讀 EBML／Block 標頭並跳過影音 payload，建出每樣本的檔案位移表，
 * 之後以 `Blob.slice` 隨機讀取，避免把數 GB～數十 GB 的 Cluster 留在記憶體裡造成 OOM。
 * 支援 SimpleBlock／BlockGroup、Xiph／Fixed-size／EBML Lacing、任意 TimestampScale、
 * CodecDelay 與 ContentCompAlgo = 3（Header Stripping）。
 */
import {
  BlobScanner,
  ID_BLOCK,
  ID_BLOCK_DURATION,
  ID_BLOCK_GROUP,
  ID_CLUSTER,
  ID_CLUSTER_TIMESTAMP,
  ID_EBML,
  ID_INFO,
  ID_REFERENCE_BLOCK,
  ID_SEEK_HEAD,
  ID_SEGMENT,
  ID_SIMPLE_BLOCK,
  ID_TRACKS,
  SEGMENT_LEVEL_IDS,
  parseInfo,
  parseLacedFrames,
  parseSeekHead,
  parseTracksMeta,
  readEbmlVint,
  readUintBE,
  type MkvTrackMeta,
  type RawFrame,
} from "./mkv-ebml";

const MAX_METADATA_ELEMENT_BYTES = 8 * 1024 * 1024;

export interface MkvSampleRef {
  /** 呈現時間戳（tick，已扣 CodecDelay）。 */
  pts: number;
  /** 取自容器 block 的時間戳。Lacing 推算的時間戳不能驗證宣告幀率。 */
  timestampAnchor: boolean;
  /** 樣本資料在 Blob 內的位元組起始位置。 */
  offset: number;
  /** 樣本資料總位元組數（含 headerPrefix 長度）。 */
  size: number;
  /** 關鍵影格旗標。 */
  key: boolean;
}

export interface MkvTrackScan {
  timescale: number;
  ticksPerMs: number;
  samples: MkvSampleRef[];
  /** ContentCompAlgo = 3（Header Stripping）需補回的前綴；無則 null。 */
  headerPrefix: Uint8Array | null;
  /** DefaultDuration（tick）；無則 null。 */
  defaultDuration: number | null;
  defaultDurationNs: number | null;
  timestampScaleNs: number;
}

export type MkvScanResult =
  | { ok: true; video: MkvTrackScan; audio: MkvTrackScan | null }
  | { ok: false; reason: string };

interface RawBlock {
  timeTicks: number;
  durationTicks: number | null;
  key: boolean;
  frames: RawFrame[];
}

async function parseBlock(
  scanner: BlobScanner,
  dataStart: number,
  dataEnd: number,
  wantedTracks: ReadonlySet<number>,
  clusterTime: number,
  isSimpleBlock: boolean,
): Promise<{ trackNumber: number; block: RawBlock } | null> {
  const blockLen = dataEnd - dataStart;
  if (blockLen < 4) return null;
  const headLen = Math.min(blockLen, 16);
  const head = await scanner.readSlice(dataStart, headLen);
  const trackVint = readEbmlVint(head, 0);
  if (!trackVint || trackVint.unknown || !wantedTracks.has(trackVint.value))
    return null;
  const headerLen = trackVint.length + 3;
  if (headerLen > blockLen || headerLen > head.length) return null;
  const rawRel = (head[trackVint.length]! << 8) | head[trackVint.length + 1]!;
  const relTime = rawRel >= 0x8000 ? rawRel - 0x10000 : rawRel;
  const flags = head[trackVint.length + 2]!;
  const key = isSimpleBlock ? (flags & 0x80) !== 0 : false;
  const lacing = (flags >> 1) & 0x03;

  let frames: RawFrame[];
  if (lacing === 0) {
    const payloadStart = dataStart + headerLen;
    const size = dataEnd - payloadStart;
    if (size <= 0) return null;
    frames = [{ offset: payloadStart, size }];
  } else {
    const laceSliceLen = Math.min(blockLen, 4096);
    const laceBuf = await scanner.readSlice(dataStart, laceSliceLen);
    const parsed = parseLacedFrames(
      laceBuf,
      headerLen,
      dataEnd,
      dataStart,
      lacing,
    );
    if (!parsed) throw new RangeError("MKV lacing 格式錯誤");
    frames = parsed;
  }

  return {
    trackNumber: trackVint.value,
    block: {
      timeTicks: clusterTime + relTime,
      durationTicks: null,
      key,
      frames,
    },
  };
}

function finalizeTrack(
  blocks: readonly RawBlock[],
  meta: MkvTrackMeta,
  timestampScale: number,
  fallbackFrameUs: number,
): MkvTrackScan {
  const hasLacing = blocks.some((b) => b.frames.length > 1);
  const useMs =
    !hasLacing &&
    timestampScale === 1_000_000 &&
    meta.codecDelayNs % 1_000_000 === 0;
  const timescale = useMs ? 1000 : 1_000_000;
  const ticksPerMs = useMs ? 1 : 1000;
  const prefixLen = meta.headerPrefix?.byteLength ?? 0;

  const blockStartTicks = (b: RawBlock) =>
    useMs
      ? b.timeTicks - Math.round(meta.codecDelayNs / 1_000_000)
      : (b.timeTicks * timestampScale - meta.codecDelayNs) / 1000;

  const samples: MkvSampleRef[] = [];
  let lastFrameDurTicks = meta.defaultDurationNs
    ? (meta.defaultDurationNs / 1e9) * timescale
    : fallbackFrameUs * (timescale / 1_000_000);

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const start = blockStartTicks(block);
    const count = block.frames.length;
    if (count === 1) {
      const f = block.frames[0]!;
      samples.push({
        pts: Math.round(start),
        timestampAnchor: true,
        offset: f.offset,
        size: f.size + prefixLen,
        key: block.key,
      });
      if (i + 1 < blocks.length) {
        const gap = blockStartTicks(blocks[i + 1]!) - start;
        if (gap > 0) lastFrameDurTicks = gap;
      }
      continue;
    }

    // Laced block：跨 Cluster 也能取下一 block 的起點精確均分時間，避免小數毫秒被拒。
    let durTicks = 0;
    if (i + 1 < blocks.length) {
      const gap = blockStartTicks(blocks[i + 1]!) - start;
      if (gap > 0) durTicks = gap;
    }
    if (
      !(durTicks > 0) &&
      block.durationTicks !== null &&
      block.durationTicks > 0
    ) {
      durTicks = (block.durationTicks * timestampScale * timescale) / 1e9;
    }
    if (!(durTicks > 0) && meta.defaultDurationNs !== null) {
      durTicks = (count * meta.defaultDurationNs * timescale) / 1e9;
    }
    if (!(durTicks > 0)) durTicks = count * Math.max(1, lastFrameDurTicks);
    lastFrameDurTicks = durTicks / count;

    for (let k = 0; k < count; k++) {
      const f = block.frames[k]!;
      samples.push({
        pts: Math.round(start + (durTicks * k) / count),
        timestampAnchor: k === 0,
        offset: f.offset,
        size: f.size + prefixLen,
        key: block.key && k === 0,
      });
    }
  }

  const defaultDuration =
    meta.defaultDurationNs !== null
      ? Math.max(1, Math.round((meta.defaultDurationNs * timescale) / 1e9))
      : null;

  return {
    timescale,
    ticksPerMs,
    samples,
    headerPrefix: meta.headerPrefix,
    defaultDuration,
    defaultDurationNs: meta.defaultDurationNs,
    timestampScaleNs: timestampScale,
  };
}

/**
 * 單次串流掃描 MKV 的所有 Cluster，建立目標影音軌的樣本偏移表。
 * 整個掃描只保留固定滑動視窗，不載入影音 payload，零 Cluster 記憶體常駐。
 */
export async function scanMkvClusters(
  blob: Blob,
  targets: {
    videoTrackNumber: number;
    audioTrackNumber: number | null;
    audioFallbackFrameUs?: number;
  },
): Promise<MkvScanResult> {
  const scanner = new BlobScanner(blob);
  const ebml = await scanner.peekHeader();
  if (!ebml || ebml.id !== ID_EBML || ebml.unknown)
    return { ok: false, reason: "mkv-header" };
  scanner.skipTo(ebml.dataStart + ebml.size);

  const segment = await scanner.peekHeader();
  if (!segment || segment.id !== ID_SEGMENT)
    return { ok: false, reason: "mkv-segment" };
  const segmentDataStart = segment.dataStart;
  const segmentEnd = segment.unknown
    ? blob.size
    : Math.min(blob.size, segment.dataStart + segment.size);
  scanner.skipTo(segmentDataStart);

  const wanted = new Set<number>([targets.videoTrackNumber]);
  if (targets.audioTrackNumber !== null) wanted.add(targets.audioTrackNumber);

  let timestampScale = 1_000_000;
  let seenInfo = false;
  let seenTracks = false;
  let seekInfoOffset: number | null = null;
  let seekTracksOffset: number | null = null;
  let trackMeta = new Map<number, MkvTrackMeta>();

  const videoBlocks: RawBlock[] = [];
  const audioBlocks: RawBlock[] = [];

  const readTopMetadata = async (
    offset: number,
    expectedId: number,
  ): Promise<Uint8Array | null> => {
    const saved = scanner.pos;
    scanner.skipTo(offset);
    const hdr = await scanner.peekHeader();
    let payload: Uint8Array | null = null;
    if (
      hdr &&
      hdr.id === expectedId &&
      !hdr.unknown &&
      hdr.size <= MAX_METADATA_ELEMENT_BYTES
    ) {
      payload = await scanner.readSlice(hdr.dataStart, hdr.size);
    }
    scanner.skipTo(saved);
    return payload;
  };

  while (scanner.pos < segmentEnd) {
    const hdr = await scanner.peekHeader();
    if (!hdr) break;
    if (hdr.id === ID_EBML || hdr.id === ID_SEGMENT) break;
    const elemEnd = hdr.unknown
      ? segmentEnd
      : Math.min(segmentEnd, hdr.dataStart + hdr.size);

    if (hdr.id === ID_SEEK_HEAD && !hdr.unknown && hdr.size <= 65536) {
      const buf = await scanner.readSlice(hdr.dataStart, hdr.size);
      const parsed = parseSeekHead(buf, segmentDataStart);
      if (parsed.infoOffset !== null && seekInfoOffset === null)
        seekInfoOffset = parsed.infoOffset;
      if (parsed.tracksOffset !== null && seekTracksOffset === null)
        seekTracksOffset = parsed.tracksOffset;
      scanner.skipTo(elemEnd);
      continue;
    }

    if (
      hdr.id === ID_INFO &&
      !hdr.unknown &&
      hdr.size <= MAX_METADATA_ELEMENT_BYTES
    ) {
      timestampScale = parseInfo(
        await scanner.readSlice(hdr.dataStart, hdr.size),
      );
      seenInfo = true;
      scanner.skipTo(elemEnd);
      continue;
    }

    if (
      hdr.id === ID_TRACKS &&
      !hdr.unknown &&
      hdr.size <= MAX_METADATA_ELEMENT_BYTES
    ) {
      trackMeta = parseTracksMeta(
        await scanner.readSlice(hdr.dataStart, hdr.size),
        wanted,
      );
      seenTracks = true;
      scanner.skipTo(elemEnd);
      continue;
    }

    if (hdr.id === ID_CLUSTER) {
      if (!seenInfo && seekInfoOffset !== null) {
        const buf = await readTopMetadata(seekInfoOffset, ID_INFO);
        if (buf) timestampScale = parseInfo(buf);
        seenInfo = true;
      }
      if (!seenTracks && seekTracksOffset !== null) {
        const buf = await readTopMetadata(seekTracksOffset, ID_TRACKS);
        if (buf) trackMeta = parseTracksMeta(buf, wanted);
        seenTracks = true;
      }

      let clusterTime = 0;
      scanner.skipTo(hdr.dataStart);
      while (scanner.pos < elemEnd) {
        const child = await scanner.peekHeader();
        if (!child) {
          scanner.skipTo(elemEnd);
          break;
        }
        if (hdr.unknown && SEGMENT_LEVEL_IDS.has(child.id)) break;
        if (child.unknown) {
          scanner.skipTo(elemEnd);
          break;
        }
        const childEnd = Math.min(elemEnd, child.dataStart + child.size);

        if (child.id === ID_CLUSTER_TIMESTAMP && child.size <= 8) {
          const buf = await scanner.readSlice(child.dataStart, child.size);
          clusterTime = readUintBE(buf, 0, buf.length);
        } else if (child.id === ID_SIMPLE_BLOCK) {
          const parsed = await parseBlock(
            scanner,
            child.dataStart,
            childEnd,
            wanted,
            clusterTime,
            true,
          );
          if (parsed) {
            if (parsed.trackNumber === targets.videoTrackNumber)
              videoBlocks.push(parsed.block);
            else if (parsed.trackNumber === targets.audioTrackNumber)
              audioBlocks.push(parsed.block);
          }
        } else if (child.id === ID_BLOCK_GROUP) {
          let groupEntry: { trackNumber: number; block: RawBlock } | null =
            null;
          let hasReference = false;
          let durationTicks: number | null = null;
          scanner.skipTo(child.dataStart);
          while (scanner.pos < childEnd) {
            const sub = await scanner.peekHeader();
            if (!sub || sub.unknown) break;
            const subEnd = Math.min(childEnd, sub.dataStart + sub.size);
            if (sub.id === ID_BLOCK && !groupEntry) {
              groupEntry = await parseBlock(
                scanner,
                sub.dataStart,
                subEnd,
                wanted,
                clusterTime,
                false,
              );
            } else if (sub.id === ID_REFERENCE_BLOCK) {
              hasReference = true;
            } else if (sub.id === ID_BLOCK_DURATION && sub.size <= 8) {
              const buf = await scanner.readSlice(sub.dataStart, sub.size);
              durationTicks = readUintBE(buf, 0, buf.length);
            }
            scanner.skipTo(subEnd);
          }
          if (groupEntry) {
            groupEntry.block.key = !hasReference;
            groupEntry.block.durationTicks = durationTicks;
            if (groupEntry.trackNumber === targets.videoTrackNumber)
              videoBlocks.push(groupEntry.block);
            else if (groupEntry.trackNumber === targets.audioTrackNumber)
              audioBlocks.push(groupEntry.block);
          }
        }
        scanner.skipTo(childEnd);
      }
      if (!hdr.unknown) scanner.skipTo(elemEnd);
      continue;
    }

    if (hdr.unknown) break;
    scanner.skipTo(elemEnd);
  }

  const defaultMeta: MkvTrackMeta = {
    defaultDurationNs: null,
    codecDelayNs: 0,
    headerPrefix: null,
    unsupportedEncoding: null,
  };
  const vMeta = trackMeta.get(targets.videoTrackNumber) ?? defaultMeta;
  if (vMeta.unsupportedEncoding)
    return { ok: false, reason: vMeta.unsupportedEncoding };

  let aMeta: MkvTrackMeta | null = null;
  if (targets.audioTrackNumber !== null) {
    aMeta = trackMeta.get(targets.audioTrackNumber) ?? defaultMeta;
    if (aMeta.unsupportedEncoding)
      return { ok: false, reason: aMeta.unsupportedEncoding };
  }

  const video = finalizeTrack(videoBlocks, vMeta, timestampScale, 41_667);
  const audio =
    aMeta !== null
      ? finalizeTrack(
          audioBlocks,
          aMeta,
          timestampScale,
          targets.audioFallbackFrameUs ?? 21_333,
        )
      : null;
  return { ok: true, video, audio };
}
