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
  /** P2P 選層／預處理等待期間不綁 WebRTC MediaStream，避免露出空白畫面（passthrough-preprocess.md §4）。 */
  holdWebRTC: boolean;
  /** 房主正在預處理影片，收看端顯示「房主正在處理影片」。 */
  waitingPreprocess: boolean;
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
  const pendingReason = useSyncExternalStore(
    engine.subscribe,
    engine.getPendingReason,
  );
  const hasLink = useSyncExternalStore(engine.subscribe, engine.hasLink);
  const passthrough = tier === "transcode";
  const waitingPreprocess =
    tier === "pending" && pendingReason === "transcode-preprocess";
  const holdWebRTC = passthrough || (hasLink && tier === "pending");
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
  return {
    passthrough,
    holdWebRTC,
    waitingPreprocess,
    waitNotice,
    tierLabel,
    relay,
  };
}
