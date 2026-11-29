import { ptLog } from "../protocol/debug";
/**
 * 收看端的 MSE 管理（自寫，ADR 0007 附錄 B §3～§4、C §1、F §2；hls.js 未通過門檻）。
 *
 * - 影像、音訊各一個 SourceBuffer（無聲片只有影像），`timestampOffset = −O`；
 *   影像 append window `[0, ∞)`，音訊 `[audioStart, audioEnd)`。
 * - 每軌一條附加佇列，依序附加；`abort()` 之後重新套用 append window 與 init。
 * - 不設 `MediaSource.duration`；每一軌都送完且佇列清空、沒有 `updating` 時才 `endOfStream()`。
 */
export interface SinkConfig {
  video: string;
  audio?: string;
  offset: number;
  audioStart?: number;
  audioEnd?: number;
}

type Track = 0 | 1;

export class QuotaError extends Error {
  constructor() {
    super("QuotaExceededError");
  }
}

/** 清除已播緩衝後重試同一份資料一次（附錄 F §2）。 */
export async function appendWithQuotaRetry(
  append: () => Promise<void>,
  trim: () => Promise<void>,
) {
  try {
    await append();
  } catch (error) {
    if (!(error instanceof QuotaError)) throw error;
    await trim();
    await append();
  }
}

interface Lane {
  buffer: SourceBuffer;
  queue: {
    bytes: Uint8Array<ArrayBuffer>;
    resolve: () => void;
    reject: (e: unknown) => void;
  }[];
  busy: boolean;
  init: Uint8Array<ArrayBuffer> | null;
}

export function mediaSourceKind(): "mse" | "managed" | "none" {
  const w = globalThis as {
    ManagedMediaSource?: unknown;
    MediaSource?: unknown;
  };
  if (typeof w.MediaSource === "function") return "mse";
  if (typeof w.ManagedMediaSource === "function") return "managed";
  return "none";
}

export function isTypeSupported(mime: string): boolean {
  const w = globalThis as {
    ManagedMediaSource?: { isTypeSupported(t: string): boolean };
    MediaSource?: { isTypeSupported(t: string): boolean };
  };
  return (
    (w.MediaSource ?? w.ManagedMediaSource)?.isTypeSupported(mime) ?? false
  );
}

export class MseSink {
  readonly mediaSource: MediaSource;
  readonly url: string;
  private lanes = new Map<Track, Lane>();
  private opened: Promise<void>;
  private ended = false;
  private generation = 0;
  private destroyed = false;
  private trimming: Promise<void> | null = null;
  onStreaming: ((on: boolean) => void) | null = null;

  constructor(private readonly config: SinkConfig) {
    const w = globalThis as { ManagedMediaSource?: typeof MediaSource };
    const Ctor =
      typeof MediaSource === "function" ? MediaSource : w.ManagedMediaSource!;
    this.mediaSource = new Ctor();
    this.url = URL.createObjectURL(this.mediaSource);
    this.opened = new Promise((resolve, reject) => {
      this.mediaSource.addEventListener(
        "sourceopen",
        () => {
          if (this.destroyed) return resolve();
          try {
            this.createLanes();
            resolve();
          } catch (error) {
            reject(error);
          }
        },
        { once: true },
      );
    });
    this.mediaSource.addEventListener("startstreaming", () =>
      this.onStreaming?.(true),
    );
    this.mediaSource.addEventListener("endstreaming", () =>
      this.onStreaming?.(false),
    );
  }

  /** 交給 `<video>`：ManagedMediaSource 要先設 `disableRemotePlayback`。 */
  attach(video: HTMLVideoElement) {
    video.disableRemotePlayback = true;
    video.srcObject = null;
    video.src = this.url;
    return this.opened;
  }

  get tracks(): Track[] {
    return this.config.audio ? [0, 1] : [0];
  }

  private createLanes() {
    const make = (track: Track, mime: string) => {
      const buffer = this.mediaSource.addSourceBuffer(mime);
      buffer.mode = "segments";
      const lane: Lane = { buffer, queue: [], busy: false, init: null };
      buffer.addEventListener("updateend", () => this.next(lane));
      buffer.addEventListener("error", () =>
        this.failLane(lane, new Error("append")),
      );
      this.lanes.set(track, lane);
      this.applyWindow(track);
    };
    make(0, this.config.video);
    if (this.config.audio) make(1, this.config.audio);
  }

  private applyWindow(track: Track) {
    const b = this.lanes.get(track)!.buffer;
    b.timestampOffset = -this.config.offset;
    if (track === 1 && this.config.audioStart !== undefined) {
      // 先放寬再設定，避免 start > 舊 end 時丟出例外。
      b.appendWindowEnd = Infinity;
      // append window 不可為負（輸出時間軸在 0 之前的 AAC priming 本來就要丟掉）。
      b.appendWindowStart = Math.max(0, this.config.audioStart);
      b.appendWindowEnd = this.config.audioEnd ?? Infinity;
    } else {
      b.appendWindowStart = 0;
      b.appendWindowEnd = Infinity;
    }
  }

  private next(lane: Lane) {
    lane.busy = false;
    if (!this.active(this.generation)) return;
    const head = lane.queue[0];
    if (!head) return;
    if (lane.buffer.updating) return;
    lane.busy = true;
    try {
      lane.buffer.appendBuffer(head.bytes);
      lane.queue.shift();
      const done = () => {
        lane.buffer.removeEventListener("updateend", done);
        head.resolve();
      };
      lane.buffer.addEventListener("updateend", done);
    } catch (error) {
      lane.busy = false;
      lane.queue.shift();
      head.reject(
        error instanceof DOMException && error.name === "QuotaExceededError"
          ? new QuotaError()
          : error,
      );
    }
  }

  private failLane(lane: Lane, error: Error) {
    for (const item of lane.queue.splice(0)) item.reject(error);
  }

  /** 記住並附加 init（每次重設後要再附加一次）。 */
  setInit(track: Track, bytes: Uint8Array<ArrayBuffer>) {
    this.lanes.get(track)!.init = bytes;
    return this.append(track, bytes);
  }

  appendPiece(
    track: Track,
    index: number | null,
    bytes: Uint8Array<ArrayBuffer>,
    trimBefore: () => number,
    current: () => boolean,
  ) {
    return appendWithQuotaRetry(
      () => {
        if (!current()) throw new Error("stale-append");
        return index === null
          ? this.setInit(track, bytes)
          : this.append(track, bytes);
      },
      () => this.trim(trimBefore(), true),
    );
  }

  append(track: Track, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const lane = this.lanes.get(track);
    if (!lane) return Promise.reject(new Error("no-lane"));
    return new Promise((resolve, reject) => {
      lane.queue.push({ bytes, resolve, reject });
      if (!lane.busy && !lane.buffer.updating) this.next(lane);
    });
  }

  private active(generation: number): boolean {
    return (
      !this.destroyed &&
      generation === this.generation &&
      this.mediaSource.readyState !== "closed"
    );
  }

  private waitIdle(lane: Lane, generation: number) {
    return new Promise<void>((resolve) => {
      const check = () => {
        if (
          this.active(generation) &&
          (lane.buffer.updating || lane.queue.length !== 0)
        )
          return;
        lane.buffer.removeEventListener("updateend", check);
        this.mediaSource.removeEventListener("sourceclose", check);
        resolve();
      };
      lane.buffer.addEventListener("updateend", check);
      this.mediaSource.addEventListener("sourceclose", check);
      check();
    });
  }

  private async removeRange(
    lane: Lane,
    start: number,
    end: number,
    generation: number,
  ) {
    if (end <= start) return;
    await this.waitIdle(lane, generation);
    if (!this.active(generation) || lane.buffer.buffered.length === 0) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        lane.buffer.removeEventListener("updateend", done);
        this.mediaSource.removeEventListener("sourceclose", done);
        resolve();
      };
      lane.buffer.addEventListener("updateend", done);
      this.mediaSource.addEventListener("sourceclose", done);
      try {
        lane.buffer.remove(start, end);
      } catch (error) {
        ptLog(
          "sink remove failed",
          start,
          end,
          error instanceof Error ? error.message : String(error),
        );
        done();
      }
    });
  }

  /** 新 epoch（附錄 B §4 第 4 步）：清掉全部緩衝、`abort()`、重新套用 append window 與 init。 */
  async reset() {
    const generation = ++this.generation;
    this.ended = false;
    for (const [track, lane] of this.lanes) {
      if (!this.active(generation)) return;
      for (const item of lane.queue.splice(0)) item.reject(new Error("reset"));
      await this.removeRange(lane, 0, Infinity, generation);
      if (!this.active(generation)) return;
      try {
        lane.buffer.abort();
      } catch {
        // abort 在 MediaSource 不是 open 時會丟例外；remove 已讓它回到 open。
      }
      lane.busy = false;
      this.applyWindow(track);
      if (lane.init) await this.append(track, lane.init);
    }
  }

  /** 清已播緩衝：`before` 之前的範圍。 */
  async trim(before: number, waitForPrevious = false) {
    if (!(before > 0)) return;
    const gen = this.generation;
    if (this.trimming && !waitForPrevious) return;
    while (this.trimming) await this.trimming;
    if (gen !== this.generation) return;
    // 配額重試必須等清除完成。例行清除已有一筆進行中就略過。
    const trimming = (async () => {
      for (const lane of this.lanes.values()) {
        if (gen !== this.generation) return;
        const ranges = lane.buffer.buffered;
        if (ranges.length === 0 || ranges.start(0) >= before) continue;
        await this.removeRange(lane, 0, before, gen);
      }
    })();
    this.trimming = trimming;
    try {
      await trimming;
    } finally {
      this.trimming = null;
    }
  }

  buffered(track: Track): [number, number][] {
    const lane = this.lanes.get(track);
    if (!lane) return [];
    const out: [number, number][] = [];
    const ranges = lane.buffer.buffered;
    for (let i = 0; i < ranges.length; i++)
      out.push([ranges.start(i), ranges.end(i)]);
    return out;
  }

  /** 每一軌在 `[from, to)` 都有緩衝（容差 1 格以內的縫視為連續）。 */
  covers(from: number, to: number, tolerance = 0.05): boolean {
    for (const track of this.tracks) {
      const ok = this.buffered(track).some(
        ([s, e]) => s <= from + tolerance && e >= to - tolerance,
      );
      if (!ok) return false;
    }
    return true;
  }

  /** E 之後已附加的秒數（各軌取較短者）。 */
  aheadSeconds(at: number): number {
    let min = Infinity;
    for (const track of this.tracks) {
      const range = this.buffered(track).find(
        ([s, e]) => s <= at + 0.05 && e > at,
      );
      min = Math.min(min, range ? range[1] - at : 0);
    }
    return Number.isFinite(min) ? min : 0;
  }

  async endOfStream() {
    if (this.ended) return;
    const generation = this.generation;
    for (const lane of this.lanes.values())
      await this.waitIdle(lane, generation);
    if (
      !this.active(generation) ||
      this.mediaSource.readyState !== "open" ||
      !this.appendIdle
    )
      return;
    this.mediaSource.endOfStream();
    this.ended = true;
  }

  get appendIdle(): boolean {
    return [...this.lanes.values()].every(
      (lane) => !lane.buffer.updating && !lane.busy && lane.queue.length === 0,
    );
  }

  get appendIdle(): boolean {
    return [...this.lanes.values()].every(
      (lane) => !lane.buffer.updating && !lane.busy && lane.queue.length === 0,
    );
  }

  destroy() {
    this.destroyed = true;
    this.generation++;
    this.onStreaming = null;
    for (const lane of this.lanes.values())
      this.failLane(lane, new Error("destroyed"));
    this.lanes.clear();
    URL.revokeObjectURL(this.url);
  }
}
