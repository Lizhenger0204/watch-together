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
): PassthroughSwitchProps {
  const engine = host.passthrough;
  const view = useSyncExternalStore(engine.subscribe, engine.getView);
  const { videoRef, videoKey, file } = source;
  useEffect(() => {
    engine.attachVideo(videoRef.current);
  }, [engine, videoRef, videoKey]);
  useEffect(() => () => engine.attachVideo(null), [engine]);
  useEffect(() => {
    void engine.setFile(enabled ? file : null);
  }, [engine, enabled, file]);
  return {
    on: enabled,
    disabled: !idle,
    analyzing: view.analyzing,
    sourceIssue: view.sourceIssue,
    audioNotice: view.audioNotice,
    onChange: (on) => host.setPassthrough(on),
  };
}
