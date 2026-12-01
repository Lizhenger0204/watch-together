import { useEffect, useSyncExternalStore, type RefObject } from "react";
import type { HostSession } from "./host-session";
import type { PassthroughSwitchProps } from "./PassthroughSwitch";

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
  if (enabled) {
    for (const [memberId, tier] of Object.entries(view.tiers)) {
      // 經 TURN（附錄 H）：「中繼・轉碼 1080P」「中繼・即時轉播 1080P」；判斷只在房主本機。
      const relay = view.relayed[memberId];
      const name =
        tier === "passthrough"
          ? "原片直送"
          : tier === "transcode"
            ? "轉碼"
            : tier === "live"
              ? "即時轉播"
              : null;
      if (!name) continue;
      tierLabels[memberId] =
        relay === undefined || tier === "passthrough"
          ? name
          : `中繼・${name}${relay ? ` ${relay}` : ""}`;
    }
  }
  const switchProps: PassthroughSwitchProps = {
    on: enabled,
    disabled: !idle,
    analyzing: view.analyzing,
    sourceIssue: view.sourceIssue,
    audioNotice: view.audioNotice,
    onChange: (on) => host.setPassthrough(on),
    uploadBps: view.uploadBps,
    onUploadChange: (bps) => engine.setUploadBps(bps),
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
