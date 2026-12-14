import { Play } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  PlayerControls,
  useFullscreen,
  usePlayerVolume,
  type PlayerControlsProps,
} from "../../components/player";
import type { Quality } from "@project/shared";
import type { ViewerSession } from "../room/viewer-session";
import { watchPlaybackProgress } from "./playback-progress";
import { playerStatus } from "./player-status";
import { relayHintText } from "./relay-hint";
import { usePassthroughPlayback } from "./use-passthrough-playback";

// 收看端播放器（streaming.md §7）：原生 <video srcObject>，只有音量與全螢幕。
// 自動播放政策會擋有聲音的播放，所以進房一律先顯示「點擊開始觀看」，點擊後才 play()；
// play() 被拒時恢復覆蓋層。<video> 不可加 autoPlay：從邀請頁按「加入」後，Chrome 已把那次
// 點擊算成使用者手勢，autoPlay 會在覆蓋層還在時就播出聲音。

/** 有 track 且暫停中才 play()；播放失敗時呼叫 onBlocked（恢復覆蓋層讓使用者重試）。 */
function playIfReady(video: HTMLMediaElement | null, onBlocked: () => void) {
  const stream = video?.srcObject;
  if (!video || !(stream instanceof MediaStream)) return;
  if (stream.getTracks().length === 0 || !video.paused) return;
  video.play().catch((error: unknown) => {
    // 換 srcObject 會中斷前一次 play()（AbortError），新的 stream 會再呼叫一次，不用處理。
    if (
      video.srcObject !== stream ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      return;
    onBlocked();
  });
}

export function ViewerPlayer({
  viewer,
  hostName,
  hostOnline,
  hostPresent,
  danmaku,
  danmakuOverlay,
  chat,
  quality = null,
}: {
  viewer: ViewerSession;
  /** 房間畫質（經 TURN 第三層時的提示要用，附錄 H）。 */
  quality?: Quality | null;
  hostName: string | null;
  hostOnline: boolean;
  /** 房主是否仍在房間成員名單內。 */
  hostPresent?: boolean;
  /** 控制列的彈幕開關與設定面板。 */
  danmaku?: PlayerControlsProps["danmaku"];
  /** 播放器容器內的彈幕層（隨全螢幕一起顯示）。 */
  danmakuOverlay?: ReactNode;
  /**
   * 控制列的聊天室按鈕。`onOpen` 必須同時展開側欄並切到「聊天」分頁：
   * 全螢幕時按下會先退出全螢幕再呼叫它，不論側欄原本停在哪個分頁。
   */
  chat?: { open: boolean; onToggle: () => void; onOpen: () => void };
}) {
  const view = useSyncExternalStore(viewer.subscribe, viewer.getView);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [audioFallbackStream, setAudioFallbackStream] =
    useState<MediaStream | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  /** 使用者點過「開始觀看」（取得播放權限）。 */
  const [armed, setArmed] = useState(false);
  const volume = usePlayerVolume();
  const fullscreen = useFullscreen(frameRef, videoRef);
  const [fullscreenError, setFullscreenError] = useState("");
  const { remoteStream, state } = view;
  // P2P 轉碼與預處理等待期間不綁 WebRTC srcObject（ADR 0007、passthrough-preprocess.md §4）。
  const { holdWebRTC, waitingPreprocess, waitNotice, tierLabel, relay } =
    usePassthroughPlayback(
      viewer.passthrough,
      videoRef,
      armed,
      useCallback(() => setArmed(false), []),
    );
  // 經 TURN 觀看時的提示（附錄 H）：第三層的解析度取畫面高度（onResize 更新）。
  const [videoHeight, setVideoHeight] = useState(0);
  const relayHint = relayHintText(relay, { quality, videoHeight });

  // 靜音用 muted 屬性（見下方 JSX），音量另外套到 <video> 與備援 <audio>。
  const level = volume.volume;
  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = level;
    if (audioRef.current) audioRef.current.volume = level;
  }, [level]);

  // 空的 MediaStream 先綁進 Chrome，後來只加音軌時，播放器可能會一直等 metadata。
  const connected = state === "playing" || state === "buffering";
  const playableStream =
    !holdWebRTC &&
    remoteStream &&
    (connected || remoteStream.getTracks().length > 0)
      ? remoteStream
      : null;
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playableStream) return;
    video.srcObject = playableStream;
    return () => {
      if (video.srcObject === playableStream) video.srcObject = null;
      setAudioFallbackStream(null);
    };
  }, [playableStream]);

  const watching = armed && connected && !holdWebRTC;
  const playingAudioOnly =
    connected && !!remoteStream && audioFallbackStream === remoteStream;
  useEffect(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!watching || !video || !audio || !remoteStream) return;
    return watchPlaybackProgress(
      video,
      remoteStream,
      viewer.getReceiveBitrate,
      (stalled) => viewer.setBuffering(stalled, remoteStream),
      {
        element: audio,
        start: () => setAudioFallbackStream(remoteStream),
      },
    );
  }, [watching, remoteStream, viewer]);

  // 房主的空 video transceiver 也會產生 receiver track。Chrome 等第一格時，
  // 用純音軌播放；原 video 保留完整 stream，一有影像便能接手。
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !playingAudioOnly || !remoteStream) return;
    audio.srcObject = new MediaStream(remoteStream.getAudioTracks());
    return () => {
      audio.pause();
      audio.srcObject = null;
    };
  }, [playingAudioOnly, remoteStream]);

  // 傳輸用 addTrack 加入 track 不會觸發 MediaStream 的 addtrack 事件，
  // 所以在連線狀態變化時（例如變成 playing）補一次 play()。
  useEffect(() => {
    if (!armed) return;
    playIfReady(videoRef.current, () => setArmed(false));
    playIfReady(audioRef.current, () => setArmed(false));
    // P2P 轉碼改回即時轉播時 playableStream 從 null 變成 stream，要再補一次 play()。
  }, [armed, remoteStream, state, playingAudioOnly, playableStream]);

  const status = playerStatus({
    live: view.live,
    state,
    errorMessage: view.error?.message ?? null,
    hostName,
    hostOnline,
    hostPresent,
    retry: view.retry && {
      ...view.retry,
      errorMessage: view.retry.error?.message ?? null,
    },
  });
  const overlayStatus = waitingPreprocess
    ? { text: "房主正在處理影片", tone: "info" as const, reconnect: false }
    : status;

  return (
    <div className="grid min-w-0">
      <div
        ref={frameRef}
        className="relative grid aspect-video grid-cols-[minmax(0,1fr)] overflow-hidden bg-black text-white"
        data-testid="viewer-stage"
      >
        <video
          ref={videoRef}
          className="h-full w-full object-contain"
          playsInline
          muted={volume.muted || playingAudioOnly}
          onResize={(event) => {
            if (event.currentTarget.videoWidth > 0)
              setAudioFallbackStream(null);
            setVideoHeight(event.currentTarget.videoHeight);
          }}
        />
        <audio ref={audioRef} hidden muted={volume.muted} />
        {tierLabel && (
          <p
            className="absolute top-2 right-2 z-10 rounded bg-black/60 px-2 py-0.5 text-xs"
            data-testid="viewer-tier"
          >
            {tierLabel}
          </p>
        )}
        {relayHint && (
          <p
            className="absolute top-9 right-2 left-2 z-10 rounded bg-black/70 px-2 py-1 text-center text-xs"
            role="status"
            data-testid="relay-hint"
          >
            {relayHint}
          </p>
        )}
        {waitNotice && (
          <p
            className="absolute top-2 left-2 z-10 rounded bg-black/70 px-2 py-1 text-xs"
            role="status"
          >
            {waitNotice === "self"
              ? "緩衝中，其他人正在等你"
              : "等待其他人緩衝"}
          </p>
        )}
        {/* 連線失敗時直接給「重新連線」，即使還沒按過開始觀看（按鈕本身就是使用者手勢）。 */}
        {!armed && !overlayStatus.reconnect ? (
          <button
            type="button"
            className="absolute inset-0 z-10 grid place-items-center bg-black/50 text-white transition-colors hover:bg-black/40 focus-visible:ring-2 focus-visible:ring-[#0072b2] focus-visible:outline-none focus-visible:ring-inset"
            onClick={() => {
              setArmed(true);
              playIfReady(videoRef.current, () => setArmed(false));
              playIfReady(audioRef.current, () => setArmed(false));
            }}
          >
            <span className="grid justify-items-center gap-2 px-4 text-center">
              <span className="grid size-14 place-items-center rounded-full bg-zinc-600/75 text-white">
                <Play
                  className="ml-0.5 size-6 fill-current"
                  strokeWidth={1.75}
                />
              </span>
              <span className="text-sm font-medium">點擊開始觀看</span>
              {overlayStatus.text && (
                <span className="text-xs wrap-anywhere whitespace-pre-line text-zinc-200">
                  {overlayStatus.text}
                </span>
              )}
            </span>
          </button>
        ) : (
          overlayStatus.text && (
            <div
              role={overlayStatus.tone === "error" ? "alert" : "status"}
              data-testid={
                waitingPreprocess ? "viewer-preprocess-wait" : undefined
              }
              className={`absolute inset-0 z-10 grid place-items-center px-4 text-center ${
                !waitingPreprocess && state === "buffering"
                  ? "pointer-events-none"
                  : "bg-black/65"
              }`}
            >
              <div className="grid justify-items-center gap-3">
                <p
                  className={`text-sm wrap-anywhere whitespace-pre-line ${
                    overlayStatus.tone === "error"
                      ? "text-red-200"
                      : "text-zinc-200"
                  } ${!waitingPreprocess && state === "buffering" ? "rounded-sm bg-black/70 px-3 py-1.5" : ""}`}
                >
                  {overlayStatus.text}
                </p>
                {overlayStatus.reconnect && (
                  <button
                    type="button"
                    className="inline-flex min-h-9 items-center rounded bg-[#0072b2] px-4 text-sm font-medium text-white hover:bg-[#005a8d] focus-visible:ring-2 focus-visible:ring-[#0072b2] focus-visible:outline-none"
                    onClick={() => {
                      setArmed(true);
                      viewer.reconnect();
                    }}
                  >
                    重新連線
                  </button>
                )}
              </div>
            </div>
          )
        )}

        {danmakuOverlay}
        {/* 收看端控制列：音量、彈幕、聊天室入口與全螢幕（streaming.md §7），放在全螢幕容器內。 */}
        <PlayerControls
          volume={volume}
          danmaku={danmaku}
          chat={
            chat
              ? {
                  open: fullscreen.active ? false : chat.open,
                  onToggle: () => {
                    if (!fullscreen.active) {
                      chat.onToggle();
                      return;
                    }
                    // 退出全螢幕成功後才打開聊天，避免側欄在全螢幕背後切換、退出失敗時畫面錯亂。
                    const exit = document.exitFullscreen?.();
                    if (!exit) {
                      chat.onOpen();
                      return;
                    }
                    exit.then(chat.onOpen, () => {});
                  },
                }
              : undefined
          }
          fullscreen={{
            on: fullscreen.active,
            disabled: !fullscreen.supported,
            onToggle: () => {
              setFullscreenError("");
              fullscreen.toggle(setFullscreenError);
            },
          }}
        />
      </div>
      {fullscreenError && (
        <p role="alert" className="px-4 pt-2 text-xs text-red-600">
          {fullscreenError}
        </p>
      )}
    </div>
  );
}
