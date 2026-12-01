import {
  useEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type {
  PassthroughViewer,
  RelayInfo,
} from "../passthrough/viewer/engine";

/**
 * 原片直送（ADR 0007 第一層）時，`<video>` 交給 MSE 引擎（不設 `srcObject`）；
 * 第三層時回到 `srcObject`。回傳目前是否為原片直送。
 */
export function usePassthroughPlayback(
  engine: PassthroughViewer,
  videoRef: RefObject<HTMLVideoElement | null>,
  armed: boolean,
  onBlocked: () => void,
): {
  passthrough: boolean;
  waitNotice: "self" | "others" | null;
  /** 剛從原片直送降到即時轉播（ADR 0007 D8：降層時提示一次，5 秒後收起）。 */
  degraded: boolean;
  /** MSE 模式時的標籤：原片直送或轉碼。 */
  label: string;
  /** 經 TURN 觀看（第二、三層）時的提示資料（附錄 H）。 */
  relay: RelayInfo | null;
} {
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
  // 全房等待提示隨每秒的 state 變化，輪詢即可。
  const [waitNotice, setWaitNotice] = useState<"self" | "others" | null>(null);
  useEffect(() => {
    if (!passthrough) return;
    const timer = setInterval(() => setWaitNotice(engine.waitNotice()), 500);
    return () => {
      clearInterval(timer);
      setWaitNotice(null);
    };
  }, [engine, passthrough]);
  const [degraded, setDegraded] = useState(false);
  const [wasPassthrough, setWasPassthrough] = useState(false);
  if (passthrough !== wasPassthrough) {
    setWasPassthrough(passthrough);
    if (wasPassthrough && tier === "live") setDegraded(true);
  }
  useEffect(() => {
    if (!degraded) return;
    const timer = setTimeout(() => setDegraded(false), 5000);
    return () => clearTimeout(timer);
  }, [degraded]);
  const mse = useSyncExternalStore(engine.subscribe, engine.getMseTier);
  const label = mse === "transcode" ? "轉碼" : "原片直送";
  const relay = useSyncExternalStore(engine.subscribe, engine.getRelay);
  return { passthrough, waitNotice, degraded, label, relay };
}
