/**
 * 房主端P2P 轉碼引擎的視圖型別與執行環境預設值：從 `engine.ts` 拆出，維持單檔精簡。
 */
import type { PreprocessProgress, PreprocessResult } from "../preprocess";
import type { TranscodeIssue } from "../transcode/manager";
import type { HostStateEnv } from "./host-state";
import type { SourceModel } from "./source-model";

export type MemberTier = "pending" | "transcode" | "live";

export interface PreprocessedInfo {
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}

export interface PassthroughHostView {
  /** 頁面已因 `pagehide` 隱藏，待 `pageshow` 恢復並重新判斷前不可開播（§4、§5）。 */
  pageHidden: boolean;
  /** 片源分析中。 */
  analyzing: boolean;
  /** 開播前預處理進度（docs/specs/passthrough-preprocess.md）；未預處理時 null。 */
  preprocessing: PreprocessProgress | null;
  /** 第二層正在使用預處理 4K 版本時的尺寸資訊（播放設定常駐顯示，§6）；其餘 null。 */
  preprocessed: PreprocessedInfo | null;
  /** 片源不能P2P 轉碼的原因（全房走第三層）；null = 可以或沒有片源。 */
  sourceIssue: string | null;
  /** 有音軌但不支援，只送影像（ADR D5）。 */
  audioNotice: string | null;
  /** 每位收看者目前的層級（只在房主本機顯示）。 */
  tiers: Readonly<Record<string, MemberTier>>;
  /** 每位收看者改第三層的原因（budget、relay、codec……），只在房主本機顯示。 */
  reasons: Readonly<Record<string, string>>;
  /** 房主選的上傳頻寬（bit/s，ADR 0007 D4：第一版由房主自選）。 */
  uploadBps: number;
  /** 全房等待中的名單（附錄 I）；沒有等待時 null。 */
  waiting: readonly string[] | null;
  /** 經 TURN 的第二、三層收看者 → 送出解析度（如 `1080P`，不明時空字串）；只在房主本機（附錄 H）。 */
  relayed: Readonly<Record<string, string>>;
  /** 第二層（轉碼）不能用的原因碼與診斷字串（passthrough.md §8）；可用或沒試過時 null。 */
  transcodeIssue: TranscodeIssue | null;
  /** 第一、二層最近 3 秒實際交給 `pt-data` 的總位元率（bps，全部收看者，send-meter.ts）；沒有連線時 null。 */
  sentBps: number | null;
}

export type PassthroughHostEnv = HostStateEnv & {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  sleep(ms: number): Promise<void>;
  /** 測試可注入的預處理觸發判斷（預設呼叫 `shouldPreprocess`）。 */
  shouldPreprocess?: (model: SourceModel) => Promise<boolean>;
  /** 測試可注入的預處理執行器（預設呼叫 `preprocessSource`）。 */
  preprocess?: (
    model: SourceModel,
    opts: {
      signal?: AbortSignal;
      onProgress?: (progress: PreprocessProgress) => void;
    },
  ) => Promise<PreprocessResult>;
};

export function initialHostView(): PassthroughHostView {
  return {
    pageHidden: false,
    analyzing: false,
    preprocessing: null,
    preprocessed: null,
    sourceIssue: null,
    audioNotice: null,
    tiers: {},
    reasons: {},
    uploadBps: 100e6,
    waiting: null,
    relayed: {},
    transcodeIssue: null,
    sentBps: null,
  };
}

export function realEnv(): PassthroughHostEnv {
  return {
    now: () => performance.now(),
    hostClock: () => performance.timeOrigin + performance.now(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
