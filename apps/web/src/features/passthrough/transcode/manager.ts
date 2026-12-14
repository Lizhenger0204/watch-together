/** 房主選片與畫質變更時，試轉一份供全房共用的第二層影片。 */
import {
  bitrateForLevel,
  levelBitrateCap,
  QUALITY_LEVEL_QP,
  safeTranscodeVideoBps,
  transcodeQualityLevel,
} from "@project/shared";
import type { PeerSource } from "../host/peer-session";
import { audioSegments, type TrackSegmentStore } from "../host/segment-store";
import type { SourceModel } from "../host/source-model";
import {
  frameRateLimit,
  sameRoomTarget,
  type RoomTarget,
} from "../host/source-quality";
import { ptLog } from "../protocol/debug";
import { SegFlag } from "../segment/segtable";
import { DecoderSlotError, errorCode, failureReason } from "./codec-setup";
import { sourceSlotByteLimits } from "./rate-guard";
import type { TranscodeTarget } from "./slot-encoder";
import { TRANSCODE, TranscodeStore } from "./transcode-store";

const TRIAL_TIMEOUT_MS = 15_000;
/** 播放中實測預估與上次分配時的值差超過這個比例才重新分配預算（避免每段都重新分配）。 */
const ESTIMATE_STEP = 0.15;

/** 第二層不能用的原因：`reason` 是原因碼，`detail` 是給房主回報用的診斷字串。 */
export interface TranscodeIssue {
  reason: string;
  detail: string;
}

export type TranscodeStoreFactory = (
  model: SourceModel,
  target: TranscodeTarget,
  audio: TrackSegmentStore | null,
) => TranscodeStore;

export class TranscodeManager {
  private store: TranscodeStore | null = null;
  private target: RoomTarget | null = null;
  private model: SourceModel | null = null;
  /** 第二層改讀預處理 4K 版本時保留原片模型（診斷用，passthrough-preprocess.md §3、§6）。 */
  private originalModel: SourceModel | null = null;
  private audio: TrackSegmentStore | null = null;
  private token = 0;
  private trialTimer: ReturnType<typeof setTimeout> | null = null;
  /** 這個片源與畫質已試過且不能用（試轉太慢、失敗或播放中太慢）；原因與診斷。 */
  private failure: TranscodeIssue | null = null;
  /** 最近一次試轉的倍速（診斷用）。 */
  private speed: number | null = null;
  /** 房主上傳頻寬（bps），算自動安全上限用（附錄 C §5 的預設 100 Mbps）。 */
  private uploadBps = 100_000_000;
  source: PeerSource | null = null;
  /** 試轉中（結果出來前不要把需要第二層的人推到第三層）。 */
  pending = false;
  onChange: (() => void) | null = null;
  onSlow: (() => void) | null = null;
  /**
   * 播放中預估位元率（`source.bitrate`／`videoBitrate`）更新：一律重查 TURN 閘門；`rebalance` 為真
   * （與上次分配時的值差 ≥ 15%）才重新分配預算。播放中只降不升：預估回落不讓第三層的人重選。
   */
  onEstimate: ((rebalance: boolean) => void) | null = null;
  /**
   * 每份第二層版本「最後一次實際分配預算時」用的影像預估（15% 去抖的基準，passthrough-transcode.md §5）。
   * 試轉完成時以初始預估起算；之後引擎每次分配（`noteAllocated`，含 TURN 降層觸發的那次）都更新。
   */
  private readonly allocated = new WeakMap<PeerSource, number>();

  constructor(
    private readonly nextConfig: () => number,
    private readonly createStore: TranscodeStoreFactory = (m, t, o) =>
      new TranscodeStore(m, t, o),
  ) {}

  /** 第二層影像＋原音軌的位元率（預算用）；不可用時 null。還沒試轉時用目標值估計。 */
  get bitrate(): number | null {
    if (this.source) return this.source.bitrate;
    if (!!this.failure || !this.model || !this.target) return null;
    const target = this.encodeTarget();
    return this.mediaBitrate(Math.min(target.bitrate, target.maxVideoBitrate));
  }

  get issue(): TranscodeIssue | null {
    return this.failure;
  }

  /** 房主改上傳頻寬：只更新安全上限，不重新試轉（已公布的段照舊）。 */
  setUploadBps(bps: number) {
    if (!(bps > 0) || bps === this.uploadBps) return;
    this.uploadBps = bps;
    if (this.store && this.model && this.target)
      this.store.setMaxVideoBitrate(this.encodeTarget().maxVideoBitrate);
    this.refreshEstimate();
  }

  /**
   * 播放中依最近轉出幾段的實測更新預估（passthrough-transcode.md §5）：試轉只量片頭，之後畫面變難壓時
   * 預留與 TURN 閘門要跟上。每次都原地改同一個 `PeerSource`（config 不變，收看端不必重新握手）並通知引擎：
   * TURN 8 Mbps 是硬上限，每次都要用新值重查；預算重新分配才用 15% 門檻去抖（`rebalance`）。
   * 配速照舊依每段實際大小（附錄 C §4），不受影響。
   */
  private refreshEstimate() {
    const { source, store } = this;
    if (!source || !store || !this.model || !this.target) return;
    const current = source.videoBitrate ?? 0;
    const next = trialVideoBitrate(
      this.encodeTarget(),
      store.measuredVideoBitrate,
    );
    if (next === current) return;
    source.videoBitrate = next;
    source.bitrate = this.mediaBitrate(next);
    const allocated = this.allocated.get(source) ?? 0;
    const rebalance =
      !(allocated > 0) ||
      Math.abs(next - allocated) / allocated >= ESTIMATE_STEP;
    ptLog("transcode estimate", current, next, rebalance);
    this.onEstimate?.(rebalance);
  }

  /** 引擎剛用目前的預估分配過預算：記下作為下一次 15% 比較的基準。 */
  noteAllocated() {
    const { source } = this;
    if (source?.videoBitrate) this.allocated.set(source, source.videoBitrate);
  }

  setTarget(target: RoomTarget) {
    if (this.target && sameRoomTarget(this.target, target)) return;
    this.target = target;
    this.restart();
  }

  setSource(model: SourceModel | null, original?: SourceModel | null) {
    this.model = model;
    this.originalModel = model ? (original ?? null) : null;
    this.audio = model && audioSegments(model);
    this.restart();
  }

  /** 「原片」以所選影音軌平均位元率扣除沿用的音訊。 */
  get sourceVideoCap(): number | undefined {
    if (!this.model || this.target?.level !== "source") return undefined;
    return Math.max(1, this.model.bitrate - this.audioBitrate());
  }

  /** 片源影音平均位元率（所選影音軌）；量不到時 null（T-154 只用換算表）。 */
  private sourceMediaBitrate(): number | null {
    const bps = this.model!.bitrate;
    return Number.isFinite(bps) && bps > 0 ? bps : null;
  }

  private encodeTarget(): TranscodeTarget {
    const model = this.model!;
    const target = this.target!;
    const sourceHeight =
      model.video.entry.kind === "video" ? model.video.entry.height : 0;
    const height =
      target.level === "source"
        ? sourceHeight
        : Math.min(target.targetHeight ?? sourceHeight, sourceHeight);
    const level = transcodeQualityLevel(target.level);
    const sourceVideoCap = this.sourceVideoCap;
    // T-154：影像等級上限 = min(片源影音 × 百分比 − 沿用音軌, 換算表)，影音合計不超過原片 × 百分比；
    // 「原片」是 100%（= 片源影音 − 音軌）、不查表（passthrough-transcode.md §2）。
    const levelVideoCap =
      sourceVideoCap ??
      levelBitrateCap(
        height,
        level,
        this.sourceMediaBitrate(),
        this.audioBitrate(),
      );
    const safe = safeTranscodeVideoBps(
      this.uploadBps,
      height,
      this.audioBitrate(),
    );
    const slotByteLimits = this.originalModel
      ? sourceSlotByteLimits(this.originalModel, levelVideoCap)
      : undefined;
    return {
      height,
      level,
      qp: QUALITY_LEVEL_QP[level],
      bitrate: Math.min(bitrateForLevel(height, level), levelVideoCap),
      maxVideoBitrate: safe,
      sourceVideoCap,
      levelVideoCap,
      ...(slotByteLimits ? { slotByteLimits } : {}),
      maxFramerate: frameRateLimit(model, target),
    };
  }

  private audioBitrate() {
    const model = this.model!;
    const audioBytes =
      model.plan.audio?.reduce((sum, slice) => sum + slice.bytes, 0) ?? 0;
    const { start, end } = model.timeline.interval;
    return end > start ? Math.ceil((audioBytes * 8) / (end - start)) : 0;
  }

  private mediaBitrate(videoBps: number) {
    return videoBps + this.audioBitrate();
  }

  private clearTrialTimer() {
    if (this.trialTimer) clearTimeout(this.trialTimer);
    this.trialTimer = null;
  }

  private restart() {
    ++this.token;
    this.clearTrialTimer();
    this.pending = false;
    this.failure = null;
    this.speed = null;
    this.store?.close();
    this.store = null;
    this.source = null;
    this.start();
  }

  /**
   * 診斷字串：片源 codec、尺寸、加速方式、試轉倍速與錯誤代碼（`errorCode`）。
   * 只放固定格式的欄位，不放錯誤訊息原文、檔名或使用者資料。
   */
  private describe(store: TranscodeStore | null, error?: unknown) {
    const m = this.originalModel ?? this.model;
    const codec = m ? (/codecs="([^"]+)"/.exec(m.video.mime)?.[1] ?? "?") : "?";
    const entry = m?.video.entry;
    const from =
      entry?.kind === "video" ? `${entry.width}x${entry.height}` : "?";
    const d = store?.diagnostics;
    const parts = [`${codec} ${from}→${d ? `${d.width}x${d.height}` : "?"}`];
    if (this.originalModel && this.model?.video.entry.kind === "video") {
      const pre = this.model.video.entry;
      parts.push(`pre=${pre.width}x${pre.height}`);
    }
    if (d) {
      const dec = d.decoders?.length
        ? d.decoders.join(">")
        : (d.decoder ?? "?");
      parts.push(`dec=${dec} enc=${d.encoder ?? "?"}`);
      if (d.mode) parts.push(d.qp === null ? d.mode : `${d.mode}(qp=${d.qp})`);
    }
    if (this.speed !== null) parts.push(`speed=${this.speed.toFixed(2)}x`);
    if (error !== undefined) parts.push(`err=${errorCode(error)}`);
    if (error instanceof DecoderSlotError) {
      const { index, received, expected, from, to, completion } = error.slot;
      parts.push(
        `slot=${index} frames=${received}/${expected} t=${from.toFixed(3)}-${to.toFixed(3)}s end=${completion}`,
      );
    }
    return parts.join(" ").slice(0, 200);
  }

  private fail(reason: string, store: TranscodeStore | null, error?: unknown) {
    this.clearTrialTimer();
    this.failure = { reason, detail: this.describe(store, error) };
    ptLog("transcode issue", reason, this.failure.detail);
    this.source = null;
    this.store?.close();
    this.store = null;
  }

  private start() {
    const token = ++this.token;
    this.clearTrialTimer();
    const { model, audio, target } = this;
    if (!model || !target) {
      this.onChange?.();
      return;
    }
    const encodeTarget = this.encodeTarget();
    let store: TranscodeStore;
    try {
      store = this.createStore(model, encodeTarget, audio);
    } catch (error) {
      const reason = failureReason(error);
      // 不是編解碼器本身的問題（例如沒有 OffscreenCanvas）：歸為「不可用」。
      this.fail(
        reason === "transcode-error" ? "transcode-unavailable" : reason,
        null,
        error,
      );
      this.onChange?.();
      return;
    }
    this.store = store;
    store.onBitrate = () => {
      if (token === this.token && this.source) this.refreshEstimate();
    };
    store.onTooSlow = () => {
      if (token !== this.token) return;
      this.fail("transcode-slow", store);
      this.onSlow?.();
      this.onChange?.();
    };
    store.onEncodeError = (error) => {
      if (token !== this.token || this.store !== store || !this.source) return;
      this.fail(failureReason(error), store, error);
      this.onChange?.();
    };
    store.onRegenerate = () => {
      if (token !== this.token || !this.source) return;
      const previous = this.source;
      this.source = {
        ...previous,
        config: this.nextConfig(),
        videoMime: store.mime ?? previous.videoMime,
      };
      const basis = this.allocated.get(previous);
      if (basis) this.allocated.set(this.source, basis);
      this.onChange?.();
    };
    this.pending = true;
    this.onChange?.();
    const done = () => {
      this.clearTrialTimer();
      this.pending = false;
      this.onChange?.();
    };
    this.trialTimer = setTimeout(() => {
      if (token !== this.token || !this.pending) return;
      this.fail("transcode-timeout", store);
      done();
    }, TRIAL_TIMEOUT_MS);
    void store.trial().then(
      (speed) => {
        if (token !== this.token || !this.pending) return;
        ptLog("transcode trial", speed.toFixed(2), this.describe(store));
        this.speed = speed;
        if (speed >= TRANSCODE.trialSpeed && store.mime) {
          // 安全上限用試轉完成「當下」的值：試轉期間房主可能改了上傳頻寬（setUploadBps 只更新 store 的上限）。
          const videoBitrate = trialVideoBitrate(
            this.encodeTarget(),
            store.measuredVideoBitrate,
          );
          // 第二層每個時段開頭都會強制編關鍵影格（passthrough.md §8），因此每一列都是可切入的入口段。
          const transcodeModel: SourceModel = {
            ...model,
            video: {
              ...model.video,
              frameRate: encodeTarget.maxFramerate ?? model.video.frameRate,
              frameSeconds: encodeTarget.maxFramerate
                ? 1 / encodeTarget.maxFramerate
                : model.video.frameSeconds,
            },
            plan: {
              ...model.plan,
              rows: model.plan.rows.map(([start, end, flags]) => [
                start,
                end,
                flags | SegFlag.entry,
              ]),
            },
          };
          store.startMonitor();
          this.source = {
            config: this.nextConfig(),
            model: transcodeModel,
            bitrate: this.mediaBitrate(videoBitrate),
            store,
            sourceVideoCap: encodeTarget.sourceVideoCap,
            videoMime: store.mime,
            videoBitrate,
            videoHeight: encodeTarget.height,
            videoLevel: encodeTarget.level,
          };
          this.allocated.set(this.source, videoBitrate);
        } else
          this.fail(
            store.mime ? "transcode-trial-slow" : "transcode-error",
            store,
          );
        done();
      },
      (error: unknown) => {
        if (token !== this.token || !this.pending) return;
        this.fail(failureReason(error), store, error);
        done();
      },
    );
  }

  close() {
    this.token++;
    this.clearTrialTimer();
    this.store?.close();
    this.store = null;
    this.source = null;
  }
}

/**
 * 第二層的預估影像位元率（預算與 `config.videoBitrate` 用）：QP 模式事先不知道，取試轉實測與
 * 等級參考值的較大者（片頭常是黑畫面，只用實測會低估），再受安全上限約束。
 */
export function trialVideoBitrate(
  target: TranscodeTarget,
  measured: number | null,
): number {
  return Math.min(
    target.maxVideoBitrate,
    Math.max(target.bitrate, measured ?? 0),
  );
}
