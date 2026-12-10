import type { TranscodeQualityLevel } from "@project/shared";
import type {
  HostMessage,
  StateMessage,
  ViewerMessage,
} from "../protocol/messages";
import type { HostPeerSession } from "./peer-session";
import type { PeerStore } from "./segment-store";
import type { SenderClock } from "./sender";
import type { SourceModel } from "./source-model";

export interface PeerSource {
  config: number;
  model: SourceModel;
  /** 這一種送出版本的影音位元率（bit/s）。 */
  bitrate: number;
  store: PeerStore;
  /** 「原片」轉碼的影像硬上限。 */
  sourceVideoCap?: number;
  videoMime: string;
  videoBitrate?: number;
  /** 轉碼目標高度（像素）。 */
  videoHeight?: number;
  /** 轉碼畫質等級（T-151）。 */
  videoLevel?: TranscodeQualityLevel;
}

export interface PeerEnv {
  clock: SenderClock;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  /** 房主時鐘（毫秒，`performance.timeOrigin + performance.now()`）。 */
  hostClock(): number;
  /** 目前的 `state`（給新 epoch 選入口與定位用）。 */
  state(): StateMessage | null;
  /** 選入口用的房主播放速率 ρ（跳轉中、緩衝中仍算在播）；省略時用 `state.playing`。 */
  hostRate?(): number;
  onTier(
    memberId: string,
    tier: "transcode" | "live" | "pending",
    reason?: string,
  ): void;
  /**
   * 房間預算（附錄 C §5）：保留第二層的配速，或以 `null` 改走第三層。
   * 省略時用預設配速（單元測試）。
   */
  budget?(
    session: HostPeerSession,
    catchingUp: boolean,
  ): number | null | "wait";
  /** 這位收看者的層級、能力或對齊狀態改變了，請重新分配（附錄 C §5「加入、離開……時重算」）。 */
  onChange?(): void;
  /** 合格的 `status`（全房等待，附錄 I）。 */
  onStatus?(
    session: HostPeerSession,
    status: Extract<ViewerMessage, { type: "status" }>,
  ): void;
  /** 這位收看者開了新 epoch（收到 ready 或送出 reposition，附錄 F §2）。 */
  onNewEpoch?(session: HostPeerSession, epoch: number): void;
  onSwarm?(session: HostPeerSession, message: ViewerMessage): void;
  onSegment?(
    session: HostPeerSession,
    message: Extract<HostMessage, { type: "seg" }>,
  ): void;
  onAudit?(session: HostPeerSession, data: unknown, chunk: number): void;
  paceSwarm?(bytes: number): Promise<void>;
  /** `pt-data` 每幀交給頻道的位元組（房主「實際上傳」，send-meter.ts）。 */
  countSent?(bytes: number): void;
}
