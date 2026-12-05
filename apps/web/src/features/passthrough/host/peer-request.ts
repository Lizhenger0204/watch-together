/**
 * 房主端對收看者 `req` 訊息的檢查與組裝（附錄 F §2）。
 */
import { indexBitrate, startBufferSeconds } from "../budget/pace";
import { PIECE_BYTES, pieceCount } from "../protocol/constants";
import type { StateMessage, ViewerMessage } from "../protocol/messages";
import { entriesAfter, entryAtOrBefore, segmentAt } from "../segment/segtable";
import { ENTRY_ESTIMATE_MAX_S, estimateEntry } from "../sync/entry-select";
import { ROOM_WAIT } from "../sync/room-wait";
import type { PeerSource } from "./peer-session-types";
import type { DataSender, SendRequest } from "./sender";

/** 依目前房主播放狀態與配速選出本 epoch 的入口段、開播目標時間與定位期限餘量。 */
export function planPosition(input: {
  source: PeerSource;
  state: StateMessage | null;
  hostClock: number;
  memberId: string;
  rateBps: number;
  /** 房主意圖的播放速率（附錄 C §3 的 ρ）；省略時 `state.playing ? rate : 0`。 */
  hostRate?: number;
  leadBytes?: number;
}): { entry: number; until: number; waitMs: number } | null {
  const { source, state, hostClock, memberId, rateBps } = input;
  const waitExempt = state?.waitingFor.includes(memberId) ?? false;
  const rows = source.model.plan.rows;
  const startAt = (index: number) =>
    startBufferSeconds(
      indexBitrate(
        rows,
        index,
        source.store.tracks(),
        (track, i) => source.store.size(track, i),
        source.bitrate,
      ),
      input.leadBytes,
    );
  const t = state
    ? state.mediaTime +
      (state.playing ? ((hostClock - state.hostClock) / 1000) * state.rate : 0)
    : rows[0]![0];
  const rho = state?.playing ? state.rate : (input.hostRate ?? 0);
  const kpIndex = entryAtOrBefore(rows, t) ?? 0;
  const futureIndices = entriesAfter(
    rows,
    t,
    t + ENTRY_ESTIMATE_MAX_S * Math.max(rho, 1),
  );
  const knIndex = futureIndices[0] ?? null;
  const end = source.model.timeline.interval.end;
  const estimate = estimateEntry({
    t,
    rho,
    b: source.bitrate,
    r: rateBps,
    end,
    kp: rows[kpIndex]![0],
    kn: knIndex === null ? null : rows[knIndex]![0],
    nextEntries: futureIndices.map((index) => ({
      time: rows[index]![0],
      duration: rows[index]![1] - rows[index]![0],
      startS: startAt(index),
    })),
    startS: startAt(segmentAt(rows, t)),
    waitExempt,
  });
  if (estimate.entry === null) return null;
  const entry =
    estimate.entry === rows[kpIndex]![0]
      ? kpIndex
      : (futureIndices.find((index) => rows[index]![0] === estimate.entry) ??
        knIndex!);
  const openAt = t + rho * estimate.seconds;
  const until = waitExempt
    ? Math.min(t + ROOM_WAIT.bufferSeconds, end)
    : Math.min(openAt + startAt(segmentAt(rows, openAt)), end);
  const waitMs = Number.isFinite(estimate.seconds)
    ? Math.round(
        Math.min(ENTRY_ESTIMATE_MAX_S, Math.max(0, estimate.seconds)) * 1000,
      )
    : 0;
  return { entry, until, waitMs };
}

export type ReqCheck =
  | { ok: true; request: SendRequest }
  | { ok: false; action: "ignore" | "nack" | "protocol" };

export function buildSendRequest(
  m: Extract<ViewerMessage, { type: "req" }>,
  ctx: {
    source: PeerSource | null | undefined;
    sender: DataSender | null;
    epoch: number;
    gateOpen: boolean;
  },
): ReqCheck {
  const { source, sender, epoch, gateOpen } = ctx;
  if (!source || !sender || m.config !== source.config)
    return { ok: false, action: "nack" };
  if (m.epoch !== epoch) return { ok: false, action: "ignore" };
  if (!gateOpen) return { ok: false, action: "nack" };
  const { store, model } = source;
  if (!store.tracks().includes(m.track))
    return { ok: false, action: "protocol" };
  const size = m.index === null ? null : store.size(m.track, m.index);
  // 第二層已公布的段被清出快取：房主開新 config（附錄 F §2），這次回 nack。
  if (m.index !== null && !size && store.lost?.(m.track, m.index))
    return { ok: false, action: "nack" };
  if (m.index !== null && (m.index >= model.plan.rows.length || !size))
    return { ok: false, action: "protocol" };
  const load =
    m.index === null
      ? () => store.init(m.track)
      : () => store.segment(m.track, m.index!);
  const total = size === null ? 4 : pieceCount(size);
  if (m.pieces[0] >= m.pieces[1] || m.pieces[1] > total)
    return { ok: false, action: "protocol" };
  const queued = sender.queuedBytes(
    (r) => (r.pieces[1] - r.pieces[0]) * PIECE_BYTES,
  );
  if (
    queued + (m.pieces[1] - m.pieces[0]) * PIECE_BYTES >
    16 * 1024 * 1024 + PIECE_BYTES
  )
    return { ok: false, action: "protocol" };
  return {
    ok: true,
    request: {
      reqId: m.reqId,
      config: m.config,
      track: m.track,
      index: m.index,
      pieces: m.pieces,
      start: m.index === null ? -Infinity : model.plan.rows[m.index]![0],
      localBps: indexBitrate(
        model.plan.rows,
        m.index,
        store.tracks(),
        (track, index) => store.size(track, index),
        source.bitrate,
      ),
      load,
    },
  };
}
