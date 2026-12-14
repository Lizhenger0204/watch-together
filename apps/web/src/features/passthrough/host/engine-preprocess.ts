/**
 * 房主端開播前預處理的生命週期與 `pagehide`／`pageshow` 監聽
 *（從 `engine.ts` 拆出，維持單檔 20 KB 上限；docs/specs/passthrough-preprocess.md §4–§6）。
 */
import {
  preprocessOutputSize,
  preprocessSource,
  shouldPreprocess,
  type PreprocessProgress,
  type PreprocessResult,
} from "../preprocess";
import type { TranscodeIssue } from "../transcode/manager";
import type { PassthroughHostEnv, PreprocessedInfo } from "./engine-view";
import type { SourceModel } from "./source-model";

export interface PreprocessHostHooks {
  onPageHide(): void;
  onPageShowRestore(file: Blob): void;
}

export class HostPreprocessGlue {
  private abort: AbortController | null = null;
  private disposeFile: (() => Promise<void>) | null = null;
  private hiddenByPagehide = false;
  private currentFile: Blob | null = null;
  private readonly pagehideHandler: () => void;
  private readonly pageshowHandler: (event: Event) => void;
  issue: TranscodeIssue | null = null;
  info: PreprocessedInfo | null = null;

  constructor(
    private readonly env: PassthroughHostEnv,
    private readonly hooks: PreprocessHostHooks,
  ) {
    this.pagehideHandler = () => {
      this.hiddenByPagehide = true;
      this.hooks.onPageHide();
    };
    this.pageshowHandler = (event) => {
      const persisted = (event as { persisted?: boolean } | null)?.persisted;
      if (!persisted || !this.hiddenByPagehide) return;
      this.hiddenByPagehide = false;
      if (this.currentFile) this.hooks.onPageShowRestore(this.currentFile);
    };
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("pagehide", this.pagehideHandler);
      globalThis.addEventListener("pageshow", this.pageshowHandler);
    }
  }

  noteFile(file: Blob | null) {
    this.currentFile = file;
    this.hiddenByPagehide = false;
  }

  async shouldRun(model: SourceModel): Promise<boolean> {
    return (this.env.shouldPreprocess ?? shouldPreprocess)(model);
  }

  initialProgress(model: SourceModel): PreprocessProgress {
    const entry = model.video.entry;
    const size =
      entry.kind === "video"
        ? preprocessOutputSize(entry.width, entry.height)
        : { width: 0, height: 0 };
    return {
      percent: 0,
      remainingSeconds: null,
      width: size.width,
      height: size.height,
    };
  }

  async run(
    model: SourceModel,
    onProgress: (progress: PreprocessProgress) => void,
    isCurrent: () => boolean,
  ): Promise<PreprocessResult | null> {
    const controller = new AbortController();
    this.abort = controller;
    let result: PreprocessResult;
    try {
      result = await (this.env.preprocess ?? preprocessSource)(model, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (isCurrent() && !controller.signal.aborted) onProgress(progress);
        },
      });
    } catch {
      if (this.abort === controller) this.abort = null;
      if (!isCurrent()) return null;
      const reason =
        controller.signal.aborted && controller.signal.reason === "cancel"
          ? "transcode-preprocess-cancel"
          : "transcode-preprocess";
      this.issue = { reason, detail: reason };
      return { ok: false, issue: this.issue };
    }
    if (this.abort === controller) this.abort = null;
    if (!isCurrent()) {
      if (result.ok) void result.dispose().catch(() => {});
      return null;
    }
    // 取消優先：即使預處理回傳了其他錯誤，只要使用者已取消就固定回報 cancel。
    if (controller.signal.aborted && controller.signal.reason === "cancel") {
      if (result.ok) void result.dispose().catch(() => {});
      const issue =
        !result.ok && result.issue.reason === "transcode-preprocess-cancel"
          ? result.issue
          : {
              reason: "transcode-preprocess-cancel",
              detail: result.ok ? "" : result.issue.detail,
            };
      this.issue = issue;
      return { ok: false, issue };
    }
    if (result.ok) {
      this.disposeFile = result.dispose;
      const entry = model.video.entry;
      this.info =
        entry.kind === "video"
          ? {
              width: result.width,
              height: result.height,
              sourceWidth: entry.width,
              sourceHeight: entry.height,
            }
          : null;
    } else {
      this.issue = result.issue;
    }
    return result;
  }

  cancel() {
    const abort = this.abort;
    if (!abort || abort.signal.aborted) return;
    this.abort = null;
    abort.abort("cancel");
  }

  clear(reason = "replace") {
    this.issue = null;
    this.info = null;
    const abort = this.abort;
    this.abort = null;
    if (abort && !abort.signal.aborted) abort.abort(reason);
    const dispose = this.disposeFile;
    this.disposeFile = null;
    if (dispose) void dispose().catch(() => {});
  }

  destroy() {
    this.clear("destroy");
    this.currentFile = null;
    this.hiddenByPagehide = false;
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("pagehide", this.pagehideHandler);
      globalThis.removeEventListener("pageshow", this.pageshowHandler);
    }
  }
}
