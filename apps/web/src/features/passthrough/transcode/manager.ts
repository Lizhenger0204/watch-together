/**
 * 房主端第二層的生命週期（ADR 0007 D6、D8、T-151、T-152）：依房間解析度與畫質等級建轉碼倉庫、試轉、
 * 配發 config、回報實際位元率，太慢或要重新產生已公布的段時通知引擎。一種畫質只轉一份，需要的人共用。
 *
 * 只在需要時才試轉：房間畫質低於片源或不允許原片（全房第二層），或有收看者因能力／預算要降到第二層
 * （`demand()`）。不能用時 `issue` 記下原因碼（passthrough.md §8）與診斷字串。
 */
import {
  bitrateForLevel,
  QUALITY_LEVEL_QP,
  RELAY_MAX_BITRATE,
  safeTranscodeVideoBps,
  transcodeQualityLevel,
} from "@project/shared";
import type { PeerSource } from "../host/peer-session";
import type { SegmentStore } from "../host/segment-store";
import type { SourceModel } from "../host/source-model";
import {
  belowSource,
  frameRateLimit,
  sameRoomTarget,
  type RoomTarget,
} from "../host/source-quality";
import { ptLog } from "../protocol/debug";
import { SegFlag } from "../segment/segtable";
import { errorCode, failureReason } from "./codec-setup";
import type { TranscodeTarget } from "./slot-encoder";
import { TRANSCODE, TranscodeStore } from "./transcode-store";

/**
 * 房間畫質是「原片」（可送原片）而有人需要第二層時的降階目標：1080P、「高」畫質，安全上限另受附錄 H 的
 * 8 Mbps 約束（經 TURN 的人也能共用同一份）。
 */
export const FALLBACK_TARGET = {
  height: 1080,
  level: "high",
  maxVideoBitrate: RELAY_MAX_BITRATE,
} as const;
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
  original: SegmentStore,
) => TranscodeStore;

export class TranscodeManager {
  private store: TranscodeStore | null = null;
  private target: RoomTarget | null = null;
  private model: SourceModel | null = null;
  private original: SegmentStore | null = null;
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
   * （與上次分配時的值差 ≥ 15%）才重新分配預算；`lower` 為真（比上次分配時低 ≥ 15%）時，
   * 先前因預算或 TURN 上限降到第三層的人可以重選。
   */
  onEstimate: ((rebalance: boolean, lower: boolean) => void) | null = null;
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

  required(): boolean {
    return (
      !!this.model && !!this.target && belowSource(this.model, this.target)
    );
  }

  /** 還能用（已可用、試轉中或還沒試）。 */
  get available(): boolean {
    return !this.failure && !!this.model && !!this.target;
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
    this.onEstimate?.(rebalance, rebalance && next < allocated);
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

  setSource(model: SourceModel | null, original: SegmentStore | null) {
    this.model = model;
    this.original = original;
    this.restart();
  }

  /**
   * 有收看者需要第二層：還沒試轉就開始。回傳 true = 已可用或試轉中（呼叫端等 `onChange`），
   * false = 不能用（改第三層）。
   */
  demand(): boolean {
    if (this.source || this.pending) return true;
    if (!this.available) return false;
    this.start();
    return this.pending || !!this.source;
  }

  /**
   * 全房第二層照房間解析度（不超過片源）與畫質等級（「原片」等級以超高畫質轉）；
   * 只有個別收看者降層時用降階目標。安全上限見 `safeTranscodeVideoBps`。
   */
  private encodeTarget(): TranscodeTarget {
    const model = this.model!;
    const target = this.target!;
    const sourceHeight =
      model.video.entry.kind === "video" ? model.video.entry.height : 0;
    const fallback = !this.required();
    const height = Math.min(
      fallback ? FALLBACK_TARGET.height : (target.targetHeight ?? sourceHeight),
      sourceHeight,
    );
    const level = fallback
      ? FALLBACK_TARGET.level
      : transcodeQualityLevel(target.level);
    const safe = safeTranscodeVideoBps(
      this.uploadBps,
      height,
      this.audioBitrate(),
    );
    return {
      height,
      level,
      qp: QUALITY_LEVEL_QP[level],
      bitrate: bitrateForLevel(height, level),
      maxVideoBitrate: fallback
        ? Math.min(safe, FALLBACK_TARGET.maxVideoBitrate)
        : safe,
      ...(fallback ? {} : { maxFramerate: frameRateLimit(model, target) }),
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
    if (this.required()) this.start();
    else this.onChange?.();
  }

  /**
   * 診斷字串：片源 codec、尺寸、加速方式、試轉倍速與錯誤代碼（`errorCode`）。
   * 只放固定格式的欄位，不放錯誤訊息原文、檔名或使用者資料。
   */
  private describe(store: TranscodeStore | null, code?: string) {
    const m = this.model;
    const codec = m ? (/codecs="([^"]+)"/.exec(m.video.mime)?.[1] ?? "?") : "?";
    const entry = m?.video.entry;
    const from =
      entry?.kind === "video" ? `${entry.width}x${entry.height}` : "?";
    const d = store?.diagnostics;
    const parts = [`${codec} ${from}→${d ? `${d.width}x${d.height}` : "?"}`];
    if (d) {
      parts.push(`dec=${d.decoder ?? "?"} enc=${d.encoder ?? "?"}`);
      if (d.mode) parts.push(d.qp === null ? d.mode : `${d.mode}(qp=${d.qp})`);
    }
    if (this.speed !== null) parts.push(`speed=${this.speed.toFixed(2)}x`);
    if (code) parts.push(`err=${code}`);
    return parts.join(" ").slice(0, 200);
  }

  private fail(reason: string, store: TranscodeStore | null, code?: string) {
    this.clearTrialTimer();
    this.failure = { reason, detail: this.describe(store, code) };
    ptLog("transcode issue", reason, this.failure.detail);
    this.source = null;
    this.store?.close();
    this.store = null;
  }

  private start() {
    const token = ++this.token;
    this.clearTrialTimer();
    const { model, original, target } = this;
    if (!model || !original || !target) {
      this.onChange?.();
      return;
    }
    const encodeTarget = this.encodeTarget();
    let store: TranscodeStore;
    try {
      store = this.createStore(model, encodeTarget, original);
    } catch (error) {
      const reason = failureReason(error);
      // 不是編解碼器本身的問題（例如沒有 OffscreenCanvas）：歸為「不可用」。
      this.fail(
        reason === "transcode-error" ? "transcode-unavailable" : reason,
        null,
        errorCode(error),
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
      this.fail(failureReason(error), store, errorCode(error));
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
            tier: "transcode",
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
        this.fail(failureReason(error), store, errorCode(error));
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
