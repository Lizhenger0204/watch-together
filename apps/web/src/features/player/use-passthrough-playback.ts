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
 * 第二層時將播放器交給 MSE，第三層則接上即時轉播的 MediaStream。
 */
export function usePassthroughPlayback(
  engine: PassthroughViewer,
  videoRef: RefObject<HTMLVideoElement | null>,
  armed: boolean,
  onBlocked: () => void,
): {
  passthrough: boolean;
  waitNotice: "self" | "others" | null;
  /** 角落顯示的層級與降層原因，選層前為 null。 */
  tierLabel: string | null;
  /** 經 TURN 觀看（第二、三層）時的提示資料（附錄 H）。 */
  relay: RelayInfo | null;
} {
  const tier = useSyncExternalStore(engine.subscribe, engine.getTier);
  const liveReason = useSyncExternalStore(
    engine.subscribe,
    engine.getLiveReason,
  );
  const passthrough = tier === "transcode";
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
  const relay = useSyncExternalStore(engine.subscribe, engine.getRelay);
  const tierLabel =
    tier === "transcode"
      ? "轉碼"
      : tier === "live"
        ? liveReason
          ? `即時轉播（${fallbackReasonLabel(liveReason)}）`
          : "即時轉播"
        : null;
  return { passthrough, waitNotice, tierLabel, relay };
}
