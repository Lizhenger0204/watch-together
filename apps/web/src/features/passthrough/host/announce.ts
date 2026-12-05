/**
 * 房主公布片段（附錄 F §2「`seg`」）：要公布哪些時段、以及封裝成 `seg` 訊息。
 * 收看端要知道大小與雜湊才能要；第二層的影像在這裡先預轉（排在收看端實際的請求之後）。
 */
import type { HostMessage } from "../protocol/messages";
import type { SegRow } from "../segment/segtable";
import type { PeerSource } from "./peer-session-types";

type Seg = Extract<HostMessage, { type: "seg" }>;

/** 定位時：從入口公布到 `until + 4 秒`（至少入口那一段）。 */
function announceRange(
  rows: readonly SegRow[],
  entry: number,
  until: number,
): number[] {
  const out: number[] = [];
  for (let k = entry; k < rows.length; k++) {
    if (k !== entry && rows[k]![0] >= until + 4) break;
    out.push(k);
  }
  return out;
}

/**
 * 依收看端畫面時間：公布到「畫面時間 + LEAD_S + 4 秒」。不早於本 epoch 的入口
 * （之前的段不會被要，第二層也不該拿去轉碼），也不早於畫面時間 − 10 秒。
 */
function announceAround(
  rows: readonly SegRow[],
  bitrate: number,
  presented: number,
  entry: number,
): number[] {
  const lead = Math.min(20, (80 * 1024 * 1024 * 8) / Math.max(1, bitrate));
  const out: number[] = [];
  for (
    let k = Math.max(0, entry);
    k < rows.length && rows[k]![0] < presented + lead + 4;
    k++
  )
    if (rows[k]![1] >= presented - 10) out.push(k);
  return out;
}

/** 封裝一個時段的影音（第二層影像以預轉排隊）並組出 `seg`。 */
export async function packageSeg(
  source: PeerSource,
  index: number,
): Promise<Seg> {
  const store = source.store;
  const tracks = await Promise.all(
    store
      .tracks()
      .filter((t) => t === 0 || store.size(t, index) > 0)
      .map(async (track) => {
        const { bytes, pieces } = await store.segment(track, index, {
          prefetch: true,
        });
        return { track, size: bytes.byteLength, pieces };
      }),
  );
  return { type: "seg", config: source.config, index, tracks };
}

/**
 * 逐段封裝與公布佇列：避免一次並行拆 20+ 段鎖死房主主執行緒與 4K 播放，
 * 段間讓出事件迴圈，讓 `pt-ctl` 與 `<video>` 維持流暢。
 */
export class AnnounceQueue {
  private seen = new Set<number>();
  private queue: number[] = [];
  private draining = false;

  constructor(
    private readonly env: {
      source(): PeerSource | null | undefined;
      active(): boolean;
      deliver(seg: Seg): void;
      yieldTick(): Promise<void>;
      onError(index: number): void;
    },
  ) {}

  clear() {
    this.seen.clear();
    this.queue = [];
  }

  from(source: PeerSource, entry: number, until: number) {
    // 冷跳轉時先讓第二層的預轉改從新入口往後排，無須等新的 req。
    source.store.focus?.(entry);
    for (const index of announceRange(source.model.plan.rows, entry, until))
      this.enqueue(index);
  }

  around(source: PeerSource, presented: number, entry: number) {
    for (const index of announceAround(
      source.model.plan.rows,
      source.bitrate,
      presented,
      entry,
    ))
      this.enqueue(index);
  }

  enqueue(index: number) {
    if (this.seen.has(index)) return;
    this.seen.add(index);
    this.queue.push(index);
    if (!this.draining) void this.drain();
  }

  private async drain() {
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const source = this.env.source();
        if (!source || !this.env.active()) {
          this.queue = [];
          return;
        }
        const index = this.queue.shift()!;
        try {
          const seg = await packageSeg(source, index);
          if (this.env.source() === source && this.env.active())
            this.env.deliver(seg);
        } catch {
          if (this.env.source() === source && this.env.active()) {
            this.env.onError(index);
            this.seen.delete(index);
          }
        }
        if (this.queue.length > 0) await this.env.yieldTick();
      }
    } finally {
      this.draining = false;
    }
  }
}
