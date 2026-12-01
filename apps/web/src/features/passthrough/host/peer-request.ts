/**
 * 房主端對收看者 `req` 訊息的檢查與組裝（附錄 F §2）。
 */
import { PIECE_BYTES, pieceCount } from "../protocol/constants";
import type { ViewerMessage } from "../protocol/messages";
import type { PeerSource } from "./peer-session-types";
import type { DataSender, SendRequest } from "./sender";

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
      load,
    },
  };
}
