import {
  bitrateForLevel,
  sentVideoHeight,
  sourceBitrateOrFallback,
  transcodeQualityLevel,
  type ChatMessage,
  type ClientMessageOf,
  type Member,
  type MemberStatus,
  type Mode,
  type RoomInfo,
  type ServerMessage,
  type ServerMessageOf,
  type StreamInfo,
} from "@project/shared";
import type { ConnectionState } from "../../lib/signal";
import { roomToken } from "../../lib/storage";
import {
  originalAllowed,
  type RoomTarget,
} from "../passthrough/host/source-quality";
import {
  estimateTotalUploadBitrate,
  shouldWarnTotalUpload,
} from "../transport";

/** 聊天室畫面最多保留的近期訊息筆數（不持久化，只留在本次停留的記憶體）。 */
export const CHAT_HISTORY_LIMIT = 200;

/** 房主可以改的房間設定（room:update 去掉 type、reqId）。 */
export type RoomUpdate = Omit<ClientMessageOf<"room:update">, "type" | "reqId">;

export type RoomView = {
  connection: ConnectionState;
  room: RoomInfo | null;
  members: Member[];
  stream: StreamInfo;
  you: ServerMessageOf<"room:snapshot">["you"] | null;
  /** 第幾次收到 room:snapshot（每次重新驗證加一）。 */
  session: number;
  /** 只有房主會收到（收看者回報的連線品質）。只保留在線成員的。 */
  memberStatus: Record<string, MemberStatus>;
  /** 加入後收到的聊天訊息（不保留進房前歷史）。 */
  messages: ChatMessage[];
  closedBy: ServerMessageOf<"room:closed">["reason"] | null;
  lastError: string | null;
};

export type RoomEvent =
  | { kind: "connection"; state: ConnectionState }
  | { kind: "message"; message: ServerMessage }
  /**
   * 重新產生邀請碼的 REST 回應（WebSocket 斷線時也能更新畫面）。
   * 以伺服器單調遞增的 inviteCodeVersion 排序，只有版本較高才更新，
   * 避免多房主分頁交錯換碼時丟棄最後提交的碼，或覆蓋較新的碼。
   */
  | { kind: "invite-code"; inviteCode: string; inviteCodeVersion: number }
  | { kind: "clear-error" };

export const initialRoomView: RoomView = {
  connection: { status: "connecting" },
  room: null,
  members: [],
  stream: { live: false, title: null, startedAt: null },
  you: null,
  session: 0,
  memberStatus: {},
  messages: [],
  closedBy: null,
  lastError: null,
};

/** 晚到的舊版廣播或 snapshot：保留畫面上的較新邀請碼與版本，其餘欄位照常更新。 */
function mergeInviteCode(
  current: RoomInfo | null,
  incoming: RoomInfo,
): RoomInfo {
  if (
    current &&
    current.roomId === incoming.roomId &&
    current.inviteCode !== undefined &&
    incoming.inviteCode !== undefined &&
    (incoming.inviteCodeVersion ?? 0) < (current.inviteCodeVersion ?? 0)
  ) {
    return {
      ...incoming,
      inviteCode: current.inviteCode,
      inviteCodeVersion: current.inviteCodeVersion,
    };
  }
  return incoming;
}

export function roomReducer(state: RoomView, event: RoomEvent): RoomView {
  if (event.kind === "connection") return { ...state, connection: event.state };
  if (event.kind === "clear-error") return { ...state, lastError: null };
  if (event.kind === "invite-code") {
    if (!state.room) return state;
    if (event.inviteCodeVersion <= (state.room.inviteCodeVersion ?? 0)) {
      return state;
    }
    return {
      ...state,
      room: {
        ...state.room,
        inviteCode: event.inviteCode,
        inviteCodeVersion: event.inviteCodeVersion,
      },
    };
  }

  const message = event.message;
  switch (message.type) {
    case "room:snapshot":
      return {
        ...state,
        room: mergeInviteCode(state.room, message.room),
        members: message.members,
        stream: message.stream,
        you: message.you,
        session: state.session + 1,
        // 上一條連線期間的統計已經過時，等收看者重新回報。
        memberStatus: {},
      };
    case "room:members": {
      const ids = new Set(
        message.members.filter((m) => m.online).map((m) => m.memberId),
      );
      const memberStatus = Object.fromEntries(
        Object.entries(state.memberStatus).filter(([id]) => ids.has(id)),
      );
      return { ...state, members: message.members, memberStatus };
    }
    case "room:updated":
      return { ...state, room: mergeInviteCode(state.room, message.room) };
    case "stream:status": {
      const { live, title, startedAt } = message;
      return { ...state, stream: { live, title, startedAt } };
    }
    case "member:status":
      return {
        ...state,
        memberStatus: {
          ...state.memberStatus,
          [message.memberId]: message.status,
        },
      };
    case "chat:message": {
      const { id, memberId, nickname, role, text, sentAt } = message;
      const next = [
        ...state.messages,
        { id, memberId, nickname, role, text, sentAt },
      ];
      return {
        ...state,
        messages:
          next.length > CHAT_HISTORY_LIMIT
            ? next.slice(next.length - CHAT_HISTORY_LIMIT)
            : next,
      };
    }
    case "room:closed":
      return { ...state, closedBy: message.reason };
    case "error":
      return { ...state, lastError: message.message };
    default:
      return state;
  }
}

export type RoomExit = { notice: string };

/**
 * 需要清掉 token、離開房間回首頁的情況（protocol.md「關閉碼」：4001／4003／4401）。
 * 4000（另一分頁接手）與驗證後的 4400 留在房間頁顯示說明，不清 token。
 */
export function roomExit(view: RoomView): RoomExit | null {
  const c = view.connection;
  const reason = c.status === "closed" ? c.reason : null;
  if (view.closedBy === "kicked" || reason === "kicked") {
    return { notice: "你已被房主請出房間。如果是誤會，請向房主要新的邀請碼。" };
  }
  if (view.closedBy === "host_closed") {
    return { notice: "房主已關閉房間。" };
  }
  if (view.closedBy === "expired") {
    return {
      notice: "房間已到期（閒置太久或已超過 24 小時）。請房主重新建立房間。",
    };
  }
  if (reason === "room_closed") {
    // 只有 4001、沒收到 room:closed（例如連到已關閉的房間）：不知道是哪一種。
    return {
      notice:
        "房間已關閉（房主關閉，或閒置太久、已超過 24 小時）。請向房主確認。",
    };
  }
  if (reason === "unauthorized") {
    return { notice: "你在這個房間的身份已失效，請重新用邀請碼加入。" };
  }
  return null;
}

/**
 * 離開房間（roomExit）時清掉本機身份。只清本分頁連線用的那份憑證：共用儲存裡可能已是
 * 另一分頁剛換到的新憑證（例如舊分頁收到 4401 時）。token 格式損壞（null）就整份清掉。
 */
export function forgetRoomIdentity(roomId: string, token: string | null) {
  if (token) roomToken.clearIfCurrent(roomId, token);
  else roomToken.clear(roomId);
}

/**
 * 開播前每位收看者的預估上傳（bps，quality-levels.md §4）。是否送原片沿用選層的 `originalAllowed`
 * （passthrough-transcode.md §1，含 FPS）：送原片時是原片平均位元率（不套第三層下限）；否則是房間等級在
 * 實際送出高度的換算位元率（第二層參考值、第三層上限；「原片」等級以超高畫質換算）。
 * `video` 是片源分析結果，還沒分析完或不能原片直送時為 null（視為不送原片）。
 */
export function perViewerUploadEstimate(
  room: RoomTarget,
  video: { height: number; frameRate: number } | null,
  sourceBitrate: number | null,
  sourceHeight: number | null,
): number {
  if (video && originalAllowed(video, room))
    return sourceBitrateOrFallback(sourceBitrate);
  return bitrateForLevel(
    sentVideoHeight(sourceHeight ?? 0, room.targetHeight),
    transcodeQualityLevel(room.level),
  );
}

/**
 * P2P 模式下房主要上傳的總量（bps）與是否該提醒（streaming.md §2「P2P 總頻寬保護」）。
 * `bitrate` 是每人預估（`perViewerUploadEstimate`）；開播前所有人偏好同一層，所以可以乘人數。
 * 直播中各路層級不同，呼叫端傳 null（不提示）。轉發只上傳一份、沒有收看者時不需要提示，回 null。
 */
export function uploadHint(
  mode: Mode,
  bitrate: number | null,
  viewers: number,
) {
  if (mode !== "p2p" || viewers <= 0 || bitrate === null) return null;
  return {
    total: estimateTotalUploadBitrate(bitrate, viewers),
    warn: shouldWarnTotalUpload(bitrate, viewers),
  };
}

export const formatMbps = (bps: number) =>
  `${(bps / 1_000_000).toFixed(bps % 1_000_000 === 0 ? 0 : 1)} Mbps`;
