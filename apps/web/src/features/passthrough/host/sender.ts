/**
 * 房主端對一位收看者的資料送出（附錄 C §4 條件 1、2；附錄 F §2、§3）。
 *
 * - 每次只送一塊；送完一塊重新挑下一塊（依片段開始時間，INIT 最優先），不在小塊中間插入。
 * - 配速：`vt` 不超前現在 15 ms 以上；每塊送出後 `vt += bytes × 8 / rate`；`vt` 最多落後現在 50 ms。
 *   雙水位（附錄 C §4 條件 1）：`fill` 用 `min(capBps, 100 Mbps)`；`steady` 用
 *   `min(請求的局部位元率 b_k, capBps, 100 Mbps)`；`pause` 不開始新的小塊（已開始的送完）。
 * - 背壓：下一則訊框加總會超過 256 KiB 時等 `bufferedamountlow`（門檻 64 KiB），且 `pt-ctl` 有待送資料時禮讓。
 * - `cancel` 在下一個小塊邊界生效；閘門關著時不送任何轉碼片段（附錄 H）。
 */
import type { RtcDataChannel } from "../../transport";
import {
  FRAME_HEADER_BYTES,
  INIT_INDEX,
  KiB,
  PIECE_BYTES,
  pieceCount,
} from "../protocol/constants";
import { FrameKind, framePiece, type Track } from "../protocol/frame";
import { MAX_CHANNEL_RATE_BPS, type PaceMode } from "../budget/pace";
import type { PackagedSegment } from "./segment-store";

type RequestRange = {
  reqId: number;
  config: number;
  track: Track;
  /** null = INIT。 */
  index: number | null;
  pieces: [number, number];
  /** 片段開始時間（秒），INIT 為 -Infinity。 */
  start: number;
  /** 這塊所屬時段的局部位元率 `b_k`（bit/s，`budget/pace.ts`）。 */
  localBps?: number;
  expires?: () => boolean;
  sent?: (bytes: number) => void;
};

export type SendRequest = RequestRange &
  (
    | { load: () => Promise<PackagedSegment>; ready?: never; loadPiece?: never }
    | {
        load?: never;
        ready: (piece: number) => boolean;
        loadPiece: (piece: number) => Uint8Array | undefined;
      }
  );

export interface SenderClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const HIGH_WATER = 256 * KiB;
const LOW_WATER = 64 * KiB;
/** `pt-ctl` 有待送資料時，每次禮讓等候的間隔（ms）。 */
const CONTROL_YIELD_MS = 10;
const STALL_MS = 2_000;

export class DataSender {
  private queue: SendRequest[] = [];
  private nextPiece = new Map<number, number>();
  private running = false;
  private sendingConfig: number | null = null;

  get activeConfig(): number | null {
    return this.sendingConfig;
  }
  private stopped = false;
  private vt = 0;
  private gateOpen = true;
  sentBytes = 0;
  /** 預算或邊配額給的配速上限（bit/s）。 */
  capBps = Infinity;
  private mode: PaceMode = "fill";
  private pauseFilter?: (request: SendRequest) => boolean;
  private drainMarkers: number[] = [];

  constructor(
    private readonly channel: RtcDataChannel,
    private chunk: number,
    private readonly clock: SenderClock,
    private readonly paceShared?: (bytes: number) => Promise<void>,
    private readonly control?: Pick<RtcDataChannel, "bufferedAmount">,
    /** 每幀交給頻道後回報位元組數（含幀標頭；房主「實際上傳」，send-meter.ts）。 */
    private readonly onWire?: (bytes: number) => void,
    private readonly onStall?: () => void,
  ) {
    channel.bufferedAmountLowThreshold = LOW_WATER;
  }

  setChunk(chunk: number) {
    this.chunk = chunk;
  }

  setGate(open: boolean) {
    this.gateOpen = open;
    if (!open) {
      this.queue = [];
      this.nextPiece.clear();
    } else this.pump();
  }

  /** 目前排隊中、尚未送出的位元組（附錄 F §2 房主端檢查「在途 ≤ 16 MiB」）。 */
  queuedBytes(sizeOf: (r: SendRequest) => number): number {
    return this.queue.reduce((sum, r) => sum + sizeOf(r), 0);
  }

  has(reqId: number) {
    return this.queue.some((r) => r.reqId === reqId);
  }

  enqueue(request: SendRequest) {
    if (this.stopped || !this.gateOpen) return;
    this.queue.push(request);
    this.nextPiece.set(request.reqId, request.pieces[0]);
    this.pump();
  }

  cancel(reqId: number) {
    this.queue = this.queue.filter((r) => r.reqId !== reqId);
    this.nextPiece.delete(reqId);
  }

  cancelAndDrain(reqId: number) {
    this.cancel(reqId);
    this.drainMarkers.push(reqId);
    if (this.sendingConfig === null) this.flushDrainMarkers();
  }

  private flushDrainMarkers() {
    const markers = this.drainMarkers.splice(0);
    if (this.channel.readyState !== "open") return;
    for (const reqId of markers)
      this.channel.send(JSON.stringify({ type: "drained", reqId }));
  }

  /** 取消符合條件的請求（換 config／epoch、換頻道）。 */
  cancelWhere(predicate: (r: SendRequest) => boolean) {
    for (const r of this.queue.filter(predicate)) this.cancel(r.reqId);
  }

  stop() {
    this.stopped = true;
    this.queue = [];
  }

  private pick(): SendRequest | undefined {
    let best: SendRequest | undefined;
    for (const r of this.queue) {
      if (r.expires?.()) {
        this.cancel(r.reqId);
        continue;
      }
      if (!this.permits(r)) continue;
      if (r.ready && !r.ready(this.nextPiece.get(r.reqId)!)) continue;
      if (!best || r.start < best.start) best = r;
    }
    return best;
  }

  wake() {
    this.pump();
  }

  private pump() {
    if (this.running || this.stopped || this.channel.readyState !== "open")
      return;
    this.running = true;
    void this.run().finally(() => {
      this.running = false;
      this.sendingConfig = null;
      this.flushDrainMarkers();
      if (!this.stopped && this.gateOpen && this.pick()) this.pump();
    });
  }

  private async waitDrain(frameBytes: number, channel: RtcDataChannel) {
    let quietSince = this.clock.now();
    let previous = channel.bufferedAmount + (this.control?.bufferedAmount ?? 0);
    while (
      !this.stopped &&
      this.channel === channel &&
      channel.readyState === "open" &&
      (channel.bufferedAmount + frameBytes > HIGH_WATER ||
        (this.control?.bufferedAmount ?? 0) > 0)
    ) {
      const buffered =
        channel.bufferedAmount + (this.control?.bufferedAmount ?? 0);
      const now = this.clock.now();
      if (buffered < previous) quietSince = now;
      previous = buffered;
      if (this.onStall && now - quietSince >= STALL_MS) {
        this.stop();
        this.onStall();
        return;
      }
      if ((this.control?.bufferedAmount ?? 0) > 0) {
        await this.clock.sleep(CONTROL_YIELD_MS);
        continue;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          if (channel.onbufferedamountlow === done)
            channel.onbufferedamountlow = null;
          resolve();
        };
        channel.onbufferedamountlow = done;
        // 頻道關閉時不會再有 bufferedamountlow。
        void this.clock.sleep(250).then(done);
      });
    }
  }

  get paceMode(): PaceMode {
    return this.mode;
  }

  setPauseFilter(filter: (request: SendRequest) => boolean) {
    this.pauseFilter = filter;
  }

  private permits(request: SendRequest): boolean {
    return this.mode !== "pause" || this.pauseFilter?.(request) === true;
  }

  /** 雙水位模式（`budget/pace.ts`）；離開 `pause` 時繼續送。 */
  setMode(mode: PaceMode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.pump();
  }

  /** 這個請求此刻的配速（bit/s）。 */
  rateFor(request: Pick<SendRequest, "localBps">): number {
    const local =
      this.mode !== "fill" &&
      request.localBps !== undefined &&
      request.localBps > 0
        ? request.localBps
        : Infinity;
    return Math.min(local, this.capBps, MAX_CHANNEL_RATE_BPS);
  }

  private async pace(bytes: number, request: SendRequest) {
    const now = this.clock.now();
    this.vt = this.vt === 0 ? now : Math.max(this.vt, now - 50);
    if (this.vt > now + 15) await this.clock.sleep(this.vt - now - 15);
    this.vt += ((bytes * 8) / this.rateFor(request)) * 1000;
  }

  private async run() {
    for (;;) {
      if (this.stopped || !this.gateOpen) return;
      const request = this.pick();
      if (!request) return;
      const piece = this.nextPiece.get(request.reqId)!;
      let bytes: Uint8Array | undefined;
      try {
        if (request.loadPiece) {
          bytes = request.loadPiece(piece);
        } else {
          const segment = await request.load();
          if (piece < pieceCount(segment.bytes.byteLength))
            bytes = segment.bytes.subarray(
              piece * PIECE_BYTES,
              Math.min(segment.bytes.byteLength, (piece + 1) * PIECE_BYTES),
            );
        }
      } catch {
        this.cancel(request.reqId);
        continue;
      }
      if (!this.queue.includes(request) || !this.gateOpen) continue;
      if (!this.permits(request)) continue;
      if (!bytes) {
        this.cancel(request.reqId);
        continue;
      }
      const header = {
        kind: request.index === null ? FrameKind.init : FrameKind.segment,
        track: request.track,
        piece,
        config: request.config,
        index: request.index ?? INIT_INDEX,
        reqId: request.reqId,
      };
      const channel = this.channel;
      // 低位元率串流若仍一次送 64 KiB，單幀配速會把 vt 推超過 1.5 秒並拖垮同頻道請求；
      // 依目前配速把每幀上限縮到約 100 ms 的資料量（高位元率仍維持 this.chunk = 64 KiB）。
      const effectiveRate = this.rateFor(request);
      const frameChunk = Math.min(
        this.chunk,
        Math.max(1024, Math.floor((effectiveRate / 8) * 0.1)),
      );
      let aborted = false;
      for (const frame of framePiece(header, bytes, frameChunk)) {
        const payloadBytes = Math.max(0, frame.byteLength - FRAME_HEADER_BYTES);
        await this.pace(payloadBytes, request);
        if (this.paceShared) await this.paceShared(payloadBytes);
        await this.waitDrain(frame.byteLength, channel);
        if (
          this.stopped ||
          this.channel !== channel ||
          channel.readyState !== "open"
        )
          return;
        // 附錄 F §2／§3：取消、過期、關閘只在小塊邊界（第 0 幀送出前）生效；
        // 已開始送出的小塊必須送完，否則收看端 PieceAssembler 會判 frame-not-contiguous 違規。
        if (this.sendingConfig === null) {
          if (!this.gateOpen) return;
          if (
            !this.permits(request) ||
            !this.queue.includes(request) ||
            request.expires?.()
          ) {
            aborted = true;
            break;
          }
          this.sendingConfig = request.config;
        }
        channel.send(frame);
        this.onWire?.(frame.byteLength);
      }
      this.sendingConfig = null;
      this.flushDrainMarkers();
      if (aborted) continue;
      this.sentBytes += bytes.byteLength;
      request.sent?.(bytes.byteLength);
      if (this.queue.includes(request)) {
        this.nextPiece.set(request.reqId, piece + 1);
        if (piece + 1 >= request.pieces[1]) this.cancel(request.reqId);
      }
    }
  }
}
