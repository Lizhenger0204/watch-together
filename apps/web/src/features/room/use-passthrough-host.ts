import { useEffect, useSyncExternalStore, type RefObject } from "react";
import {
  fallbackReasonLabel,
  sourceIssueDetail,
} from "../passthrough/protocol/reason-label";
import type { HostSession } from "./host-session";
import type {
  FallbackNotice,
  PassthroughSwitchProps,
} from "./PassthroughSwitch";

/**
 * 把房主的 `<video>` 與目前片源檔交給原片直送引擎，並組出開關的 props。
 * 開關關閉時不分析片源（傳輸層也不會開 DataChannel）。
 */
export function usePassthroughHost(
  host: HostSession,
  source: {
    videoRef: RefObject<HTMLVideoElement | null>;
    videoKey: number;
    file: File | null;
  },
  enabled: boolean,
  idle: boolean,
  members: readonly { memberId: string; nickname: string }[],
): { switchProps: PassthroughSwitchProps; tierLabels: Record<string, string> } {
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
    void engine.setFile(enabled ? file : null);
  }, [engine, enabled, file]);
  const tierLabels: Record<string, string> = {};
  const fallbackNotices: FallbackNotice[] = [];
  if (enabled) {
    for (const [memberId, tier] of Object.entries(view.tiers)) {
      // 經 TURN（附錄 H）：「中繼・轉碼 1080P」「中繼・即時轉播 1080P（原因）」；判斷只在房主本機。
      const relay = view.relayed[memberId];
      const name =
        tier === "passthrough"
          ? "原片直送"
          : tier === "transcode"
            ? "轉碼"
            : tier === "live"
              ? "即時轉播"
              : "原片直送準備中";
      const base =
        relay === undefined || tier === "passthrough" || tier === "pending"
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
  }
  const switchProps: PassthroughSwitchProps = {
    on: enabled,
    disabled: !idle,
    analyzing: view.analyzing,
    sourceIssue: view.sourceIssue,
    audioNotice: view.audioNotice,
    fallbackNotices,
    transcodeIssue: view.transcodeIssue,
    onChange: (on) => host.setPassthrough(on),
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
  return { switchProps, tierLabels };
}
