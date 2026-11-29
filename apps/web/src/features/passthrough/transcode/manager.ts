/**
 * 房主端第二層的生命週期（ADR 0007 D6、D8）：依房間畫質建轉碼倉庫、試轉、配發 config、
 * 太慢或要重新產生已公布的段時通知引擎。一種畫質只轉一份，需要的人共用。
 */
import type { PeerSource } from "../host/peer-session";
import type { SegmentStore } from "../host/segment-store";
import type { SourceModel } from "../host/source-model";
import { ptLog } from "../protocol/debug";
import { TRANSCODE, TranscodeStore } from "./transcode-store";

export interface RoomTarget {
  /** null = 原片解析度。 */
  targetHeight: number | null;
  maxBitrate: number;
}

/** 房間畫質低於片源（D8：畫質低於片源 → 第二層）。 */
export function belowSource(model: SourceModel, target: RoomTarget): boolean {
  const entry = model.video.entry;
  const height = entry.kind === "video" ? entry.height : 0;
  return (
    (target.targetHeight !== null && target.targetHeight < height) ||
    target.maxBitrate < model.bitrate * 0.9
  );
}

export class TranscodeManager {
  private store: TranscodeStore | null = null;
  private target: RoomTarget | null = null;
  private model: SourceModel | null = null;
  private original: SegmentStore | null = null;
  private token = 0;
  source: PeerSource | null = null;
  /** 試轉中（結果出來前不要把需要第二層的人推到第三層）。 */
  pending = false;
  onChange: (() => void) | null = null;
  onSlow: (() => void) | null = null;

  constructor(private readonly nextConfig: () => number) {}

  /** 第二層影像＋原音軌的位元率（預算用）；不可用時 null。 */
  get bitrate(): number | null {
    if (!this.source || !this.target) return null;
    return this.target.maxBitrate + 128_000;
  }

  required(): boolean {
    return (
      !!this.model && !!this.target && belowSource(this.model, this.target)
    );
  }

  setTarget(target: RoomTarget) {
    if (
      this.target &&
      this.target.targetHeight === target.targetHeight &&
      this.target.maxBitrate === target.maxBitrate
    )
      return;
    this.target = target;
    this.restart();
  }

  setSource(model: SourceModel | null, original: SegmentStore | null) {
    this.model = model;
    this.original = original;
    this.restart();
  }

  private restart() {
    const token = ++this.token;
    this.pending = false;
    this.store?.close();
    this.store = null;
    this.source = null;
    const { model, original, target } = this;
    if (!model || !original || !target) {
      this.onChange?.();
      return;
    }
    const height =
      model.video.entry.kind === "video" ? model.video.entry.height : 0;
    let store: TranscodeStore;
    try {
      store = new TranscodeStore(
        model,
        {
          height: Math.min(target.targetHeight ?? height, height),
          bitrate: target.maxBitrate,
        },
        original,
      );
    } catch (error) {
      ptLog(
        "transcode unavailable",
        error instanceof Error ? error.message : String(error),
      );
      this.onChange?.();
      return;
    }
    this.store = store;
    store.onTooSlow = () => {
      if (token !== this.token) return;
      ptLog("transcode too slow");
      this.source = null;
      this.onSlow?.();
      this.onChange?.();
    };
    store.onRegenerate = () => {
      if (token !== this.token || !this.source) return;
      this.source = { ...this.source, config: this.nextConfig() };
      this.onChange?.();
    };
    this.pending = true;
    this.onChange?.();
    const done = () => {
      this.pending = false;
      this.onChange?.();
    };
    void store.trial().then(
      (speed) => {
        if (token !== this.token) return;
        ptLog("transcode trial", speed.toFixed(2));
        if (speed >= TRANSCODE.trialSpeed && store.mime)
          this.source = {
            config: this.nextConfig(),
            model,
            store,
            tier: "transcode",
            videoMime: store.mime,
          };
        done();
      },
      (error: unknown) => {
        if (token !== this.token) return;
        ptLog(
          "transcode trial failed",
          error instanceof Error ? error.message : String(error),
        );
        done();
      },
    );
  }

  close() {
    this.token++;
    this.store?.close();
    this.store = null;
    this.source = null;
  }
}
