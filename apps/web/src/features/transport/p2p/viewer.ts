import type { SignalData } from "@project/shared";
import type { CreateViewerTransport, ViewerTransportState } from "../index";
import {
  browserPeerConnectionFactory,
  Emitter,
  isIceConnected,
  loadIceConfig,
  peerPath,
  TransportError,
  type RtcDataChannel,
  type RtcPeerConnection,
  type TransportStats,
} from "../common";
import type { ViewerPeerLink } from "../peer-link";
import { Negotiation, peerError, subscribeUntilStopped } from "./negotiation";

/** 送出 answer 後等待 ICE 連通的期限（streaming.md §3，BUG-007）。 */
export const ICE_CONNECT_TIMEOUT_MS = 15_000;

/** 伺服器未提供 TURN 且無法建立 P2P 直連時顯示給使用者的說明（維持免金鑰定位）。 */
export const NO_DIRECT_CONNECTION_MESSAGE =
  "無法和房主直接連線。收看端若連的是房主電腦開的熱點，或雙方的網路限制直連，就可能發生。";

function iceFailureError(hasTurn: boolean, timedOut: boolean): TransportError {
  if (!hasTurn) {
    return new TransportError("PEER_FAILED", NO_DIRECT_CONNECTION_MESSAGE, {
      reason: "no_direct_connection",
    });
  }
  return timedOut
    ? new TransportError(
        "PEER_FAILED",
        "影音連線逾時，請按「重新連線」再試一次。",
        { reason: "ice_timeout" },
      )
    : new TransportError(
        "PEER_FAILED",
        "無法建立影音連線，請按「重新連線」再試一次。",
        { reason: "ice_failed" },
      );
}

interface Reception {
  round: Negotiation;
  sessionId?: string;
  pc?: RtcPeerConnection;
  answered: boolean;
  /** 本次建立連線取得的 ICE 設定是否含 TURN（僅 STUN 時為 false）。 */
  hasTurn: boolean;
  /** 送出 answer 後 ICE 仍未連通的逾時計時器。 */
  connectTimer?: ReturnType<typeof setTimeout>;
  /**
   * 在已連通的同一條連線上重新協商（房主切換 Safari 模式）：媒體沒有中斷，
   * 新 answer 送出前 ICE 仍連通就維持 playing；真正斷線時照常回報 connecting。
   */
  continuing: boolean;
  /** 原片直送掛勾（每條 PC 一個；同一條 PC 重新協商時沿用）。 */
  link?: LinkState;
}

interface LinkState {
  lifetime: AbortController;
  channels: RtcDataChannel[];
  handlers: Set<(channel: RtcDataChannel) => void>;
  pathHandlers: Set<() => void>;
}

function openLink(
  pc: RtcPeerConnection,
  hostId: string,
  onPeerLink: (link: ViewerPeerLink) => void,
): LinkState {
  const state: LinkState = {
    lifetime: new AbortController(),
    channels: [],
    handlers: new Set(),
    pathHandlers: new Set(),
  };
  pc.ondatachannel = ({ channel }) => {
    if (state.lifetime.signal.aborted) return;
    channel.binaryType = "arraybuffer";
    state.channels.push(channel);
    for (const handler of state.handlers) handler(channel);
  };
  onPeerLink({
    hostId,
    onDataChannel(handler) {
      if (state.lifetime.signal.aborted) return () => {};
      state.handlers.add(handler);
      for (const channel of state.channels) handler(channel);
      return () => state.handlers.delete(handler);
    },
    get sctpMaxMessageSize() {
      return pc.sctpMaxMessageSize;
    },
    getStats: () => pc.getStats(),
    path: () => peerPath(pc),
    onPathChange(handler) {
      if (state.lifetime.signal.aborted) return () => {};
      state.pathHandlers.add(handler);
      return () => state.pathHandlers.delete(handler);
    },
    closed: state.lifetime.signal,
  });
  const stopPair = pc.onSelectedCandidatePairChange(() => notifyPath(state));
  state.lifetime.signal.addEventListener("abort", stopPair, { once: true });
  return state;
}

function notifyPath(state: LinkState | undefined) {
  if (state?.lifetime.signal.aborted) return;
  for (const handler of [...(state?.pathHandlers ?? [])]) handler();
}

export const createP2PViewerTransport: CreateViewerTransport = (options) => {
  const remoteStream = new MediaStream();
  const events = new Emitter<{
    state: [ViewerTransportState];
    stats: [TransportStats];
    error: [TransportError];
  }>();
  let state: ViewerTransportState = "waiting";
  let run: AbortController | undefined;
  let current: Reception | undefined;
  let destroyed = false;

  function setState(next: ViewerTransportState) {
    if (destroyed || next === state) return;
    state = next;
    events.emit("state", next);
  }

  function clearTracks() {
    for (const track of remoteStream.getTracks())
      remoteStream.removeTrack(track);
  }

  function clearConnectTimer(reception: Reception | undefined) {
    if (!reception?.connectTimer) return;
    clearTimeout(reception.connectTimer);
    reception.connectTimer = undefined;
  }

  function armConnectTimer(reception: Reception) {
    if (reception.connectTimer !== undefined) return;
    reception.connectTimer = setTimeout(() => {
      reception.connectTimer = undefined;
      if (
        reception.round.active &&
        (!reception.pc || !isIceConnected(reception.pc))
      ) {
        fail(reception.round, iceFailureError(reception.hasTurn, true));
      }
    }, ICE_CONNECT_TIMEOUT_MS);
  }

  function closeReception() {
    if (!current) return;
    clearConnectTimer(current);
    current.round.cancel();
    const pc = current.pc;
    current.link?.lifetime.abort();
    current.link?.handlers.clear();
    current.link?.pathHandlers.clear();
    if (pc) {
      pc.ondatachannel = null;
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.close();
    }
    current = undefined;
  }

  function fail(round: Negotiation, error: unknown) {
    if (!round.active) return;
    const session = run;
    closeReception();
    setState("failed");
    if (!destroyed && run === session && !current)
      events.emit("error", peerError(error));
  }

  function observe(reception: Reception, pc: RtcPeerConnection) {
    if (!reception.round.active) return;
    notifyPath(reception.link);
    if (pc.connectionState === "failed" && isIceConnected(pc)) {
      fail(
        reception.round,
        new TransportError("PEER_FAILED", "影音連線失敗", {
          reason: "ice_failed",
        }),
      );
    } else if (pc.iceConnectionState === "failed") {
      clearConnectTimer(reception);
      // Keep the receivers alive: the host may still send a restart offer on this PC,
      // while surfacing the failure reason immediately so the viewer never hangs silently.
      setState("failed");
      if (!destroyed && reception.round.active)
        events.emit("error", iceFailureError(reception.hasTurn, false));
    } else if (
      isIceConnected(pc) &&
      (reception.answered || reception.continuing)
    ) {
      clearConnectTimer(reception);
      setState("playing");
    } else {
      setState("connecting");
      if (reception.answered) armConnectTimer(reception);
    }
  }

  async function answer(reception: Reception, sdp: string) {
    const { round } = reception;
    try {
      let pc = reception.pc;
      if (!pc) {
        const { iceServers, hasTurn } = await loadIceConfig(
          options,
          round.signal,
        );
        if (!round.active) return;
        reception.hasTurn = hasTurn;
        pc = (options.createPeerConnection ?? browserPeerConnectionFactory)({
          iceServers,
        });
        reception.pc = pc;
        if (options.passthrough)
          reception.link = openLink(
            pc,
            round.memberId,
            options.passthrough.onPeerLink,
          );
      }
      const connection = pc;
      round.attach(pc, "receive", (stats) => events.emit("stats", stats));
      pc.ontrack = ({ track }) => {
        if (round.active) remoteStream.addTrack(track);
      };
      pc.oniceconnectionstatechange = pc.onconnectionstatechange = () =>
        observe(reception, connection);
      await pc.setRemoteDescription({ type: "offer", sdp });
      if (!round.active) return;
      round.remoteDescriptionApplied(sdp);
      if (!round.active) return;
      const description = await pc.createAnswer();
      if (!round.active) return;
      await round.publish(pc, description, () => {
        reception.answered = true;
      });
      observe(reception, pc);
    } catch (error) {
      fail(round, error);
    }
  }

  function receive(from: string, data: SignalData) {
    const previous = current;
    const matches =
      previous?.round.memberId === from &&
      previous.round.id === data.negotiationId;
    if (data.type === "ice") {
      if (matches) previous.round.addRemoteIce(data.candidate);
      return;
    }
    if (data.type !== "offer" || matches) return;
    // The SDP origin's session id stays fixed across ICE restarts; its version changes.
    const sessionId = /^o=\S+\s+(\S+)/m.exec(data.sdp)?.[1];
    const reuse =
      previous?.answered &&
      previous.round.memberId === from &&
      previous.sessionId === sessionId;
    const round: Negotiation = new Negotiation(
      data.negotiationId,
      from,
      options.signal,
      (error) => fail(round, error),
      !reuse || previous.round.nextGatheringIsUnambiguous,
    );
    if (reuse) {
      clearConnectTimer(previous);
      previous.round.cancel();
    } else {
      closeReception();
      clearTracks();
    }
    const pc = reuse ? previous.pc : undefined;
    const reception: Reception = {
      round,
      sessionId,
      pc,
      answered: false,
      hasTurn: reuse ? previous.hasTurn : false,
      continuing: Boolean(pc && isIceConnected(pc)),
      link: reuse ? previous.link : undefined,
    };
    current = reception;
    if (!reception.continuing) setState("connecting");
    if (round.active) void answer(reception, data.sdp);
  }

  function stop() {
    if (!run) return;
    run.abort();
    run = undefined;
    closeReception();
    clearTracks();
    setState("waiting");
  }

  return {
    mode: "p2p",
    remoteStream,
    async start() {
      if (destroyed) throw new TransportError("PEER_FAILED", "傳輸已銷毀");
      if (run?.signal.aborted)
        throw new TransportError("SIGNAL_ERROR", "無法訂閱連線信令");
      if (run) return;
      run = new AbortController();
      const { signal } = run;
      setState("connecting");
      try {
        subscribeUntilStopped(
          signal,
          options.signal.onSignal(({ from, data }) => {
            if (!signal.aborted) receive(from, data);
          }),
        );
      } catch {
        const error = new TransportError("SIGNAL_ERROR", "無法訂閱連線信令");
        if (!signal.aborted) {
          run.abort();
          closeReception();
          setState("failed");
          if (run?.signal === signal && !destroyed) events.emit("error", error);
        }
        throw error;
      }
    },
    stop,
    onState: (handler) => events.on("state", handler),
    onStats: (handler) => events.on("stats", handler),
    onError: (handler) => events.on("error", handler),
    destroy() {
      destroyed = true;
      events.removeAll();
      stop();
    },
  };
};
