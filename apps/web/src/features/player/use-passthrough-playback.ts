import { useEffect, useSyncExternalStore, type RefObject } from "react";
import type { PassthroughViewer } from "../passthrough/viewer/engine";

/**
 * 原片直送（ADR 0007 第一層）時，`<video>` 交給 MSE 引擎（不設 `srcObject`）；
 * 第三層時回到 `srcObject`。回傳目前是否為原片直送。
 */
export function usePassthroughPlayback(
  engine: PassthroughViewer,
  videoRef: RefObject<HTMLVideoElement | null>,
  armed: boolean,
  onBlocked: () => void,
): boolean {
  const tier = useSyncExternalStore(engine.subscribe, engine.getTier);
  const passthrough = tier === "passthrough";
  useEffect(() => {
    engine.attachVideo(videoRef.current);
    return () => engine.attachVideo(null);
  }, [engine, videoRef]);
  useEffect(() => {
    engine.setArmed(armed);
  }, [engine, armed]);
  useEffect(() => {
    engine.onBlocked = onBlocked;
    return () => {
      engine.onBlocked = null;
    };
  }, [engine, onBlocked]);
  return passthrough;
}
