import type { SignalData } from "@project/shared";
import type { RtcDataChannel } from "../../transport";
import {
  browserPeerConnectionFactory,
  isIceConnected,
  type PeerConnectionFactory,
  type RtcPeerConnection,
} from "../../transport/common/rtc";

export type SwarmLink = {
  control: RtcDataChannel;
  data: RtcDataChannel;
  maxMessageSize: number | null;
};

type PeerOptions = {
  self: string;
  peer: string;
  pairId: number;
  iceServers: RTCIceServer[];
  signal: (data: SignalData) => void;
  opened: (link: SwarmLink) => void;
  closed: () => void;
  factory?: PeerConnectionFactory;
};

const DIRECT = new Set(["host", "srflx", "prflx"]);
const MAX_ICE = 128;
const OPEN_MS = 15_000;
const CONTROL = "sw-ctl";
const DATA = "sw-data";

/** 收看者配對的單一 WebRTC 協商，僅由伺服器核准的紀錄建立。 */
export class SwarmPeer {
  private readonly pc: RtcPeerConnection;
  private readonly initiator: boolean;
  private readonly negotiationId: string;
  private readonly stopPair: () => void;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private queue: Promise<void> = Promise.resolve();
  private pendingIce: Extract<SignalData, { type: "ice" }>[] = [];
  private offer: SignalData | null = null;
  private answer: SignalData | null = null;
  private remoteSet = false;
  private control: RtcDataChannel | null = null;
  private data: RtcDataChannel | null = null;
  private opened = false;
  private closed = false;

  constructor(private readonly options: PeerOptions) {
    this.initiator = options.self < options.peer;
    this.negotiationId = String(options.pairId);
    const iceServers = options.iceServers.flatMap((server) => {
      const urls = (
        typeof server.urls === "string" ? [server.urls] : server.urls
      ).filter((url) => /^stuns?:/i.test(url));
      return urls.length > 0 ? [{ urls }] : [];
    });
    this.pc = (options.factory ?? browserPeerConnectionFactory)({ iceServers });
    this.pc.onicecandidate = ({ candidate }) =>
      this.send({ type: "ice", negotiationId: this.negotiationId, candidate });
    this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = () =>
      this.updatePath();
    this.stopPair = this.pc.onSelectedCandidatePairChange(() =>
      this.updatePath(),
    );
    this.pc.ondatachannel = ({ channel }) => this.attach(channel);
    this.timers.push(
      setTimeout(() => {
        if (!this.opened) this.close();
      }, OPEN_MS),
    );
    if (this.initiator) this.enqueue(() => this.startOffer());
  }

  receive(message: SignalData) {
    if (message.negotiationId !== this.negotiationId) return;
    this.enqueue(async () => {
      if (message.type === "ice") {
        if (this.remoteSet) await this.pc.addIceCandidate(message.candidate);
        else if (this.pendingIce.length < MAX_ICE)
          this.pendingIce.push(message);
        return;
      }
      if (this.initiator !== (message.type === "answer")) return;
      if (this.remoteSet) {
        if (this.answer) this.send(this.answer);
        return;
      }
      await this.pc.setRemoteDescription({
        type: message.type,
        sdp: message.sdp,
      });
      this.remoteSet = true;
      for (const ice of this.pendingIce) {
        if (this.closed) return;
        await this.pc.addIceCandidate(ice.candidate);
      }
      this.pendingIce = [];
      if (message.type === "offer" && !this.closed) {
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.answer = {
          type: "answer",
          negotiationId: this.negotiationId,
          sdp: answer.sdp,
        };
        this.send(this.answer);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.stopPair();
    this.pc.close();
    this.options.closed();
  }

  private send(data: SignalData) {
    if (!this.closed) this.options.signal(data);
  }

  private enqueue(operation: () => Promise<void>) {
    this.queue = this.queue
      .then(async () => {
        if (!this.closed) await operation();
      })
      .catch(() => this.close());
  }

  private async startOffer() {
    this.attach(this.pc.createDataChannel(CONTROL, { ordered: true }));
    this.attach(this.pc.createDataChannel(DATA, { ordered: true }));
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    if (this.closed) return;
    this.offer = {
      type: "offer",
      negotiationId: this.negotiationId,
      sdp: offer.sdp,
    };
    this.send(this.offer);
    for (const ms of [3000, 8000]) {
      this.timers.push(
        setTimeout(() => {
          if (!this.remoteSet && this.offer) this.send(this.offer);
        }, ms),
      );
    }
  }

  private attach(channel: RtcDataChannel) {
    if (this.closed) {
      channel.close();
      return;
    }
    if (channel.label === CONTROL && this.control === null)
      this.control = channel;
    else if (channel.label === DATA && this.data === null) this.data = channel;
    else {
      channel.close();
      return;
    }
    channel.binaryType = "arraybuffer";
    channel.onopen = () => this.updatePath();
    channel.onclose = () => this.close();
    this.updatePath();
  }

  private updatePath() {
    if (this.closed) return;
    const pair = this.pc.selectedCandidatePairTypes();
    const direct =
      isIceConnected(this.pc) &&
      pair &&
      DIRECT.has(pair.local) &&
      DIRECT.has(pair.remote);
    if (
      this.pc.connectionState === "failed" ||
      (!direct && this.opened) ||
      pair?.local === "relay" ||
      pair?.remote === "relay"
    )
      return this.close();
    if (
      this.opened ||
      !direct ||
      this.control?.readyState !== "open" ||
      this.data?.readyState !== "open"
    )
      return;
    this.opened = true;
    this.options.opened({
      control: this.control,
      data: this.data,
      maxMessageSize: this.pc.sctpMaxMessageSize,
    });
  }
}
