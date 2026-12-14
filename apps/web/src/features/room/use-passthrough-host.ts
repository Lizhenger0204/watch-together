import { useEffect, useSyncExternalStore, type RefObject } from "react";
import type { PreprocessProgress } from "../passthrough/preprocess";
import {
  fallbackReasonLabel,
  sourceIssueDetail,
} from "../passthrough/protocol/reason-label";
import type { HostSession } from "./host-session";
import type {
  FallbackNotice,
  P2PStreamSettingsProps,
} from "./P2PStreamSettings";

/** 把 P2P 片源交給轉碼引擎，供房主頁面顯示傳輸狀態。 */
export function usePassthroughHost(
  host: HostSession,
  source: {
    videoRef: RefObject<HTMLVideoElement | null>;
    videoKey: number;
    file: File | null;
  },
  p2p: boolean,
  members: readonly { memberId: string; nickname: string }[],
): {
  streamSettings: P2PStreamSettingsProps;
  preprocess: {
    progress: PreprocessProgress;
    onCancel: () => void;
  } | null;
  /** 片源分析／預處理觸發探測或預處理進行中：禁止房主開播與播放（passthrough-preprocess.md §4）。 */
  playBlocked: boolean;
  tierLabels: Record<string, string>;
  /** 第二層最近 3 秒實際交給 pt-data 的總位元率（bps，全部收看者）；沒有連線時 null。 */
  sentBps: number | null;
} {
  const engine = host.passthrough;
  const view = useSyncExternalStore(engine.subscribe, engine.getView);
  const swarmOn = useSyncExternalStore(
    engine.swarm.subscribe,
    engine.swarm.getOptedIn,
  );
  const { videoRef, videoKey, file } = source;
  useEffect(() => {
    engine.attachVideo(videoRef.current);
  }, [engine, videoRef, videoKey]);
  useEffect(() => () => engine.attachVideo(null), [engine]);
  useEffect(() => {
    void engine.setFile(p2p ? file : null);
  }, [engine, p2p, file]);
  const tierLabels: Record<string, string> = {};
  const fallbackNotices: FallbackNotice[] = [];
  for (const [memberId, tier] of Object.entries(view.tiers)) {
    // 經 TURN（附錄 H）：「中繼・轉碼 1080P」「中繼・即時轉播 1080P（原因）」；判斷只在房主本機。
    const relay = view.relayed[memberId];
    const name =
      tier === "transcode"
        ? "轉碼"
        : tier === "live"
          ? "即時轉播"
          : "轉碼準備中";
    const base =
      relay === undefined || tier === "pending"
        ? name
        : `中繼・${name}${relay ? ` ${relay}` : ""}`;
    const rawReason = tier === "live" ? view.reasons[memberId] : undefined;
    const noSourceDetail =
      rawReason === "no-source"
        ? view.sourceIssue
          ? sourceIssueDetail(view.sourceIssue)
          : !file
            ? sourceIssueDetail("no-file")
            : "片源尚未就緒・no-source"
        : null;
    const reason =
      noSourceDetail ?? (rawReason ? fallbackReasonLabel(rawReason) : null);
    tierLabels[memberId] = reason ? `${base}（${reason}）` : base;
    if (
      tier === "live" &&
      reason &&
      !(rawReason === "no-source" && view.sourceIssue)
    ) {
      const nickname =
        members.find((m) => m.memberId === memberId)?.nickname ?? "收看者";
      fallbackNotices.push({ memberId, nickname, reason });
    }
  }
  const streamSettings: P2PStreamSettingsProps = {
    analyzing: view.analyzing,
    preprocessing: view.preprocessing,
    preprocessed: view.preprocessed,
    sourceIssue: view.sourceIssue,
    audioNotice: view.audioNotice,
    fallbackNotices,
    transcodeIssue: view.transcodeIssue,
    uploadBps: view.uploadBps,
    onUploadChange: (bps) => host.setPassthroughUploadBps(bps),
    waitingNames: view.waiting
      ? view.waiting.map(
          (id) => members.find((m) => m.memberId === id)?.nickname ?? "收看者",
        )
      : null,
    onSkipWait: () => engine.skipWait(),
    onKeepPaused: () => engine.keepPaused(),
    swarmOn,
    onSwarmChange: (on) => host.setSwarm(on),
  };
  const preprocess = view.preprocessing
    ? {
        progress: view.preprocessing,
        onCancel: () => engine.cancelPreprocess(),
      }
    : null;
  const playBlocked =
    p2p && (view.pageHidden || view.analyzing || view.preprocessing !== null);
  return {
    streamSettings,
    preprocess,
    playBlocked,
    tierLabels,
    sentBps: view.sentBps,
  };
}
