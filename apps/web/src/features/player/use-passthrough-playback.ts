import {
  useEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { fallbackReasonLabel } from "../passthrough/protocol/reason-label";
import type {
  PassthroughViewer,
  RelayInfo,
} from "../passthrough/viewer/engine";

/**
 * 原片直送（ADR 0007 第一、二層）時，`<video>` 交給 MSE 引擎（不設 `srcObject`）；
 * 第三層時回到 `srcObject`。房主有開原片直送時持續回傳層級標籤（含落到第三層的原因）。
 */
export function usePassthroughPlayback(
  engine: PassthroughViewer,
  videoRef: RefObject<HTMLVideoElement | null>,
  armed: boolean,
  onBlocked: () => void,
): {
  passthrough: boolean;
  waitNotice: "self" | "others" | null;
  /** 角落顯示的層級與降層原因；房主未開原片直送時為 null。 */
  tierLabel: string | null;
  /** 經 TURN 觀看（第二、三層）時的提示資料（附錄 H）。 */
  relay: RelayInfo | null;
} {
  const tier = useSyncExternalStore(engine.subscribe, engine.getTier);
  const liveReason = useSyncExternalStore(
    engine.subscribe,
    engine.getLiveReason,
  );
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
  const mse = useSyncExternalStore(engine.subscribe, engine.getMseTier);
  const relay = useSyncExternalStore(engine.subscribe, engine.getRelay);
  const tierLabel =
    tier === "passthrough"
      ? mse === "transcode"
        ? "轉碼"
        : "原片直送"
      : tier === "live"
        ? liveReason
          ? `即時轉播（${fallbackReasonLabel(liveReason)}）`
          : "即時轉播"
        : null;
  return { passthrough, waitNotice, tierLabel, relay };
}
