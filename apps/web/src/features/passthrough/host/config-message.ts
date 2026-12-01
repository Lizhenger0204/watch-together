/** 房主握手的 `config` 與分頁 `segtable`（附錄 B §4、F §2、F §4）。 */
import type { HostMessage } from "../protocol/messages";
import type { PackagedSegment } from "./segment-store";
import type { PeerSource } from "./peer-session-types";

const SEG_PAGE = 300;

/** 送出影像的高度：第二層用轉碼目標，原片用片源（附錄 H 的提示與房主標籤）。 */
export function sourceHeight(source: PeerSource): number | null {
  if (source.videoHeight) return source.videoHeight;
  const entry = source.model.video.entry;
  return entry.kind === "video" ? entry.height : null;
}

export function configMessages(
  source: PeerSource,
  chunk: number,
  init: readonly PackagedSegment[],
): HostMessage[] {
  const { model, store } = source;
  const tracks = store.tracks();
  const conf = (t: 0 | 1, mime: string) => {
    const packaged = init[tracks.indexOf(t)]!;
    return {
      mime,
      init: { size: packaged.bytes.byteLength, pieces: packaged.pieces },
    };
  };
  const { interval } = model.timeline;
  const height = sourceHeight(source);
  const out: HostMessage[] = [
    {
      type: "config",
      config: source.config,
      tier: source.tier ?? "passthrough",
      chunk,
      video: conf(0, source.videoMime ?? model.video.mime),
      ...(model.audio ? { audio: conf(1, model.audio.mime) } : {}),
      offset: model.timeline.offset,
      start: interval.start,
      end: interval.end,
      ...(interval.audioStart !== undefined
        ? { audioStart: interval.audioStart, audioEnd: interval.audioEnd }
        : {}),
      bitrate: source.bitrate,
      ...(height ? { height } : {}),
      ...(source.videoBitrate ? { videoBitrate: source.videoBitrate } : {}),
      frame: model.video.frameSeconds,
      lastFrame: model.video.lastFrameSeconds,
      segments: model.plan.rows.length,
    },
  ];
  const rows = model.plan.rows;
  for (let first = 0, page = 0; first < rows.length; first += SEG_PAGE, page++)
    out.push({
      type: "segtable",
      config: source.config,
      page,
      first,
      segs: rows.slice(first, first + SEG_PAGE),
      last: first + SEG_PAGE >= rows.length,
    });
  return out;
}
