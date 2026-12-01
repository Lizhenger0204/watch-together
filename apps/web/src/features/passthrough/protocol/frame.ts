/**
 * 資料頻道的分框（ADR 0007 附錄 F §3）。
 *
 * 每則 = 20 bytes 標頭（big-endian）＋資料。同一條頻道一次只送一塊：第一則
 * `offset = 0`，之後每則接在前一則後面；`offset + 長度 = 塊大小` 即這塊結束。
 */
import { FRAME_HEADER_BYTES, INIT_INDEX } from "./constants";

export const FrameKind = { init: 1, segment: 2, audit: 3 } as const;
export type FrameKind = (typeof FrameKind)[keyof typeof FrameKind];
export const Track = { video: 0, audio: 1 } as const;
export type Track = (typeof Track)[keyof typeof Track];

export interface FrameHeader {
  kind: FrameKind;
  track: Track;
  piece: number;
  config: number;
  /** 時段序號；init 為 `INIT_INDEX`。 */
  index: number;
  /** 請求編號（抽查時為 `auditId`）。 */
  reqId: number;
  offset: number;
}

const U16 = 0xffff;
const U32 = 0xffffffff;

function isUint(value: number, max: number) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

export function encodeFrame(
  header: FrameHeader,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (
    !isUint(header.piece, U16) ||
    !isUint(header.config, U32) ||
    !isUint(header.index, U32) ||
    !isUint(header.reqId, U32) ||
    !isUint(header.offset, U32)
  ) {
    throw new RangeError("分框標頭欄位超出範圍");
  }
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, header.kind);
  view.setUint8(1, header.track);
  view.setUint16(2, header.piece);
  view.setUint32(4, header.config);
  view.setUint32(8, header.index);
  view.setUint32(12, header.reqId);
  view.setUint32(16, header.offset);
  out.set(payload, FRAME_HEADER_BYTES);
  return out;
}

export type DecodedFrame =
  | { ok: true; header: FrameHeader; payload: Uint8Array }
  | { ok: false; reason: string };

export function decodeFrame(buffer: ArrayBuffer): DecodedFrame {
  if (buffer.byteLength <= FRAME_HEADER_BYTES)
    return { ok: false, reason: "frame-too-short" };
  const view = new DataView(buffer);
  const kind = view.getUint8(0);
  const track = view.getUint8(1);
  if (kind !== 1 && kind !== 2 && kind !== 3)
    return { ok: false, reason: "frame-kind" };
  if (track !== 0 && track !== 1) return { ok: false, reason: "frame-track" };
  const header: FrameHeader = {
    kind,
    track,
    piece: view.getUint16(2),
    config: view.getUint32(4),
    index: view.getUint32(8),
    reqId: view.getUint32(12),
    offset: view.getUint32(16),
  };
  if ((header.kind === FrameKind.init) !== (header.index === INIT_INDEX))
    return { ok: false, reason: "frame-init-index" };
  return {
    ok: true,
    header,
    payload: new Uint8Array(buffer, FRAME_HEADER_BYTES),
  };
}

/** 把一塊拆成多則（每則整體 ≤ `chunk`）。 */
export function* framePiece(
  header: Omit<FrameHeader, "offset">,
  piece: Uint8Array,
  chunk: number,
): Generator<Uint8Array<ArrayBuffer>> {
  const room = chunk - FRAME_HEADER_BYTES;
  if (!(room > 0)) throw new RangeError("chunk 太小");
  if (piece.byteLength === 0) throw new RangeError("塊不可為空");
  for (let offset = 0; offset < piece.byteLength; offset += room) {
    yield encodeFrame(
      { ...header, offset },
      piece.subarray(offset, Math.min(piece.byteLength, offset + room)),
    );
  }
}

/**
 * 判斷一則資料屬於哪個請求。`active` 時要給這一塊的公布大小；
 * `stale`：本頻道發出過、但已取消或不屬於本 epoch 的請求（丟棄、不算違規）；
 * `violation`：從沒發出過的 `reqId`、或請求範圍不符。
 */
export type FrameTarget =
  | { status: "active"; pieceSize: number }
  | { status: "stale" }
  | { status: "violation"; reason: string };

export type AssembleResult =
  | { type: "partial"; header: FrameHeader }
  | { type: "dropped" }
  | { type: "piece"; header: FrameHeader; data: Uint8Array }
  | { type: "violation"; reason: string };

/**
 * 單一頻道的組裝器。只負責分框的合法性與組裝；雜湊驗證、附加與記帳由呼叫端做。
 */
export class PieceAssembler {
  private current?: {
    header: FrameHeader;
    size: number;
    buffer?: Uint8Array;
    received: number;
    stale: boolean;
  };

  constructor(
    private readonly chunk: number,
    private readonly resolve: (header: FrameHeader) => FrameTarget,
  ) {}

  /** 正在組裝的位元組數（計入收看端的 16 MiB 上限）。 */
  get pendingBytes(): number {
    return this.current && !this.current.stale ? this.current.received : 0;
  }

  push(message: ArrayBuffer): AssembleResult {
    if (message.byteLength > this.chunk)
      return { type: "violation", reason: "frame-over-chunk" };
    const decoded = decodeFrame(message);
    if (!decoded.ok) return { type: "violation", reason: decoded.reason };
    const { header, payload } = decoded;
    // 已丟棄中的塊不知道大小：下一塊（offset 0）開始時結束丟棄。
    if (
      this.current?.stale &&
      header.offset === 0 &&
      !sameStream(this.current.header, header)
    )
      this.current = undefined;
    const current = this.current;
    if (current) {
      if (
        !sameStream(current.header, header) ||
        header.offset !== current.received
      )
        return { type: "violation", reason: "frame-not-contiguous" };
    } else if (header.offset !== 0) {
      return { type: "violation", reason: "frame-offset" };
    }
    let state = current;
    if (!state) {
      const target = this.resolve(header);
      if (target.status === "violation")
        return { type: "violation", reason: target.reason };
      if (target.status === "active" && !(target.pieceSize > 0))
        return { type: "violation", reason: "frame-piece-size" };
      state = {
        header,
        // 已取消的請求不知道（也不需要）大小：接到下一則 offset 0 為止。
        size: target.status === "active" ? target.pieceSize : Infinity,
        received: 0,
        stale: target.status === "stale",
      };
      if (!state.stale) state.buffer = new Uint8Array(state.size);
      this.current = state;
    }
    const end = header.offset + payload.byteLength;
    if (end > state.size)
      return { type: "violation", reason: "frame-over-piece" };
    state.buffer?.set(payload, header.offset);
    state.received = end;
    if (state.stale) {
      return { type: "dropped" };
    }
    if (end < state.size) return { type: "partial", header: state.header };
    this.current = undefined;
    return {
      type: "piece",
      header: { ...state.header, offset: 0 },
      data: state.buffer!,
    };
  }

  /**
   * 已取消請求的那一塊：送方會在小塊邊界停下，收看端不知道它的大小，
   * 收到下一塊的 `offset = 0` 時結束丟棄。呼叫端在 `cancel` 後呼叫。
   */
  markStale(isStale: (header: FrameHeader) => boolean) {
    if (this.current && isStale(this.current.header)) {
      this.current.stale = true;
      this.current.buffer = undefined;
      this.current.size = Infinity;
    }
  }

  /** 換頻道或重設時丟掉組裝中的資料。 */
  reset() {
    this.current = undefined;
  }
}

function sameStream(a: FrameHeader, b: FrameHeader) {
  return (
    a.kind === b.kind &&
    a.track === b.track &&
    a.piece === b.piece &&
    a.config === b.config &&
    a.index === b.index &&
    a.reqId === b.reqId
  );
}
