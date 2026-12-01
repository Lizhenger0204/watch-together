/**
 * 收看端的請求規劃（ADR 0007 附錄 F §2）。純函式：給定片段表、目前的持有狀態與限制，
 * 回傳下一批該送出的請求（依優先順序）。散布關閉時來源只有房主。
 *
 * - **接收空間預留**：所有來源合計「已預留＋已收到未附加」≤ 16 MiB；保留區（尚未附加的 INIT
 *   ＋每一軌本 epoch 最早還沒附加的那一段）永遠可以送，其他請求只能用 `16 MiB − 保留區`。
 * - **超前限制**：只要「開始時間 ≤ L + LEAD_S」的段，且「E 之後已附加＋已預留＋已收到未附加
 *   ≤ LEAD_BYTES」。例外：與「狀態機此刻等待的範圍」重疊的段不受這兩道限制，例外造成的超額
 *   最多 `4 MiB + INIT`。
 * - 每個來源最多 2 個請求在途。
 */
import {
  MAX_REQUESTS_PER_SOURCE,
  MAX_SEGMENT_BYTES,
  RECEIVE_LIMIT_BYTES,
} from "../protocol/constants";
import type { SegRow } from "../segment/segtable";

export type TrackId = 0 | 1;

export type SegmentHolding = "none" | "requested" | "received" | "appended";

export interface PlanInput {
  rows: readonly SegRow[];
  tracks: readonly TrackId[];
  /** 公布的片段大小（封裝後）；該時段該軌沒有 sample 時為 0。 */
  size(track: TrackId, index: number): number;
  holding(track: TrackId, index: number): SegmentHolding;
  /** 每一軌尚未附加的 INIT 大小（已附加為 0）；INIT 是否已請求。 */
  initPending: Readonly<Record<TrackId, { bytes: number; requested: boolean }>>;
  /** 每一軌本 epoch 下一個要附加的時段（依序附加）。 */
  nextToAppend: Readonly<Record<TrackId, number>>;
  /** 本 epoch 的起點（入口段）。 */
  entryIndex: number;
  reservedBytes: number;
  receivedUnappendedBytes: number;
  /** SourceBuffer 中 E 之後的位元組。 */
  aheadBytes: number;
  /** 附錄 C §4 的 L（秒）與 LEAD_S、LEAD_BYTES。 */
  lead: { from: number; seconds: number; bytes: number };
  /** 狀態機此刻等待的範圍（秒）；沒有時 null。 */
  urgent: { from: number; to: number } | null;
  /** 這個來源目前在途的請求數。 */
  inFlight: number;
  /** 散布時來源總計可用的請求槽位，依來源逐一檢查。 */
  maxInFlight?: number;
}

export interface PlannedRequest {
  track: TrackId;
  /** `null` = INIT。 */
  index: number | null;
  bytes: number;
  urgent: boolean;
}

export function planRequests(input: PlanInput): PlannedRequest[] {
  const out: PlannedRequest[] = [];
  let slots = (input.maxInFlight ?? MAX_REQUESTS_PER_SOURCE) - input.inFlight;
  if (slots <= 0) return out;
  const used = input.reservedBytes + input.receivedUnappendedBytes;
  let leadUsed = input.aheadBytes + used;
  // 保留區：尚未附加的 INIT＋每一軌下一個要附加的段。保留區內已請求／已收到的部分本來就在
  // used 裡；其他請求只能用 `16 MiB − 保留區`，保留區的請求永遠可以送（合計仍 ≤ 16 MiB）。
  let zone = 0;
  let zoneHeld = 0;
  let initTotal = 0;
  for (const track of input.tracks) {
    const init = input.initPending[track];
    const next = input.nextToAppend[track];
    const nextBytes = input.size(track, next);
    initTotal += init.bytes;
    zone += init.bytes + nextBytes;
    if (init.requested) zoneHeld += init.bytes;
    const held = input.holding(track, next);
    if (held === "requested" || held === "received") zoneHeld += nextBytes;
  }
  let otherUsed = Math.max(0, used - zoneHeld);
  const otherLimit = RECEIVE_LIMIT_BYTES - zone;
  const exceptionCap = MAX_SEGMENT_BYTES + initTotal;
  // 先前放行的例外（已附加、已預留、已收到未附加）已經超過 LEAD_BYTES 的部分也算在上限裡。
  let exceptionUsed = Math.max(0, leadUsed - input.lead.bytes);

  // 1. INIT（保留區，永遠可送）。
  for (const track of input.tracks) {
    const init = input.initPending[track];
    if (slots > 0 && init.bytes > 0 && !init.requested) {
      out.push({ track, index: null, bytes: init.bytes, urgent: true });
      slots--;
      // 同一批的 INIT 也算進超前量與例外的超額，後面的急件才不會讓總超額超過上限。
      const over = Math.min(
        init.bytes,
        Math.max(0, leadUsed + init.bytes - input.lead.bytes),
      );
      leadUsed += init.bytes;
      exceptionUsed += over;
    }
  }

  // 2. 依開始時間、急件優先。
  const candidates: {
    track: TrackId;
    index: number;
    urgent: boolean;
    start: number;
  }[] = [];
  for (let index = input.entryIndex; index < input.rows.length; index++) {
    const [start, end] = input.rows[index]!;
    const urgent =
      input.urgent !== null &&
      start < input.urgent.to &&
      end > input.urgent.from;
    for (const track of input.tracks) {
      if (index < input.nextToAppend[track]) continue;
      if (
        input.size(track, index) === 0 ||
        input.holding(track, index) !== "none"
      )
        continue;
      candidates.push({ track, index, urgent, start });
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.urgent) - Number(a.urgent) ||
      a.start - b.start ||
      a.track - b.track,
  );

  for (const c of candidates) {
    if (slots <= 0) break;
    const bytes = input.size(c.track, c.index);
    const inZone = c.index === input.nextToAppend[c.track];
    if (!inZone && otherUsed + bytes > otherLimit) continue;
    // 超前限制（急件例外，超額有上限）。
    const withinLead =
      c.start <= input.lead.from + input.lead.seconds &&
      leadUsed + bytes <= input.lead.bytes;
    if (!withinLead) {
      if (!c.urgent) continue;
      const over = Math.min(
        bytes,
        Math.max(0, leadUsed + bytes - input.lead.bytes),
      );
      if (exceptionUsed + over > exceptionCap) continue;
      exceptionUsed += over;
    }
    out.push({ track: c.track, index: c.index, bytes, urgent: c.urgent });
    if (!inZone) otherUsed += bytes;
    leadUsed += bytes;
    slots--;
  }
  return out;
}

/** 附錄 F §2 的逾時表（毫秒）。 */
export const REQUEST_TIMEOUT_MS = {
  urgent: { firstByte: 1_500, stall: 1_500 },
  prefetch: { firstByte: 3_000, stall: 3_000 },
} as const;

/** 房主當來源時：同一收看者向房主在途的請求 ≤ 16 MiB，超過算協定錯誤（附錄 F §2）。 */
export function hostServeCheck(
  request: { config: number; epoch: number; bytes: number },
  current: {
    config: number;
    epoch: number;
    inFlightBytes: number;
    gateOpen: boolean;
  },
): "serve" | "nack" | "stale" | "violation" {
  if (request.config !== current.config || !current.gateOpen) return "nack";
  if (request.epoch !== current.epoch) return "stale";
  if (current.inFlightBytes + request.bytes > RECEIVE_LIMIT_BYTES)
    return "violation";
  return "serve";
}
