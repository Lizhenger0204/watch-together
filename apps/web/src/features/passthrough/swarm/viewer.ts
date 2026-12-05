import { ptLog } from "../protocol/debug";
import type { ServerMessage } from "@project/shared";
import {
  FRAME_HEADER_BYTES,
  leadSeconds,
  LEAD_BYTES_DEFAULT,
  pieceCount,
} from "../protocol/constants";
import { framePiece, FrameKind, PieceAssembler } from "../protocol/frame";
import {
  parseMessage,
  type HostMessage,
  type ViewerMessage,
} from "../protocol/messages";
import {
  drainedSchema,
  swarmControlSchema,
  type SourceAssignment,
} from "../protocol/swarm-messages";
import type { TrackId } from "../request/plan";
import type { SegRow } from "../segment/segtable";
import type {
  EpochReceiver,
  ReceiverEnv,
  RequestSource,
  SegInfo,
} from "../viewer/receiver";
import type { ReceiverDrains } from "../viewer/receiver-drains";
import { SwarmCache } from "./cache";
import type { SwarmLink } from "./peer";
import { SwarmUpload } from "./upload";
import { SwarmViewerPeers, type SwarmClientMessage } from "./viewer-peers";

type Binding = {
  send(message: ViewerMessage): void;
  receiver(): EpochReceiver | null;
  drains: ReceiverDrains;
  hostClock(): number;
  offset(): number;
  rows(): readonly SegRow[];
  segments(): ReadonlyMap<number, Map<TrackId, SegInfo>>;
  audit(frames: Iterable<Uint8Array<ArrayBuffer>>): boolean;
  hostChunk(): number;
  /** 收齊一塊：交給收看端驗證、附加（附加失敗由收看端降層，不關這條鄰居連線）。 */
  piece(...args: Parameters<EpochReceiver["piece"]>): void;
};
type Reception = { link: SwarmLink; pairId: number; lastRequest: number };

/** 附錄 D §7：手機、平板、行動網路、省流量、記憶體小的裝置預設只下載。 */
export function defaultUpload(): { mbps: number; reason: OffReason | null } {
  if (typeof navigator === "undefined") return { mbps: 0, reason: "device" };
  const nav = navigator as Navigator & {
    userAgentData?: { mobile?: boolean };
    connection?: { type?: string; saveData?: boolean };
    deviceMemory?: number;
  };
  const mobile =
    nav.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod/i.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
  if (mobile) return { mbps: 0, reason: "mobile" };
  if (nav.connection?.type === "cellular" || nav.connection?.saveData)
    return { mbps: 0, reason: "cellular" };
  if ((nav.deviceMemory ?? Infinity) <= 4) return { mbps: 0, reason: "device" };
  return { mbps: 30, reason: null };
}

export type OffReason = "mobile" | "cellular" | "device";
export type ViewerSwarmView = {
  /** 房主對這條連線開啟了散布（`swarmMode`）。 */
  enabled: boolean;
  /** 收看者選的上傳頻寬（Mbps，0 = 只下載）。 */
  uploadMbps: number;
  /** 沒選過時依裝置預設只下載的原因；選過或桌面為 null。 */
  defaultOff: OffReason | null;
};

const clock = () => performance.timeOrigin + performance.now();
const TEN_MINUTES = 600_000;

/** 一個房間的收看端散布狀態，換房主 pt-ctl 時釋放該連線的指派。 */
export class ViewerSwarm {
  private binding: Binding | null = null;
  private config = -1;
  private bitrate = 0;
  private enabled = false;
  private declared: number;
  private defaultOff: OffReason | null;
  private effective = 0;
  private reported = "";
  private selfSuspended = false;
  private hiddenSince: number | null = null;
  private slowSince: number | null = null;
  private samples: { at: number; bytes: number }[] = [];
  private lastHave = -Infinity;
  private channels = new Map<string, Reception>();
  private assignments = new Map<number, SourceAssignment[]>();
  private blocked = new Map<string, number>();
  private cache = new SwarmCache();
  private peers: SwarmViewerPeers;
  private upload = new SwarmUpload({
    cache: this.cache,
    clock: () => this.binding?.hostClock() ?? Infinity,
    send: (message) => this.binding?.send(message),
    start: (index) => this.binding?.rows()[index]?.[0],
  });
  private listeners = new Set<() => void>();
  private view: ViewerSwarmView;
  private readonly saveUpload?: (mbps: number) => void;

  constructor(options: {
    send: (m: SwarmClientMessage) => boolean;
    iceServers: (signal: AbortSignal) => Promise<RTCIceServer[]>;
    /** 收看者上次選的上傳頻寬；null = 沒選過，依裝置預設。 */
    savedUploadMbps?: number | null;
    saveUpload?: (mbps: number) => void;
  }) {
    const fallback = defaultUpload();
    const saved = options.savedUploadMbps ?? null;
    this.declared = saved ?? fallback.mbps;
    this.defaultOff = saved === null ? fallback.reason : null;
    this.saveUpload = options.saveUpload;
    this.view = this.snapshot();
    this.peers = new SwarmViewerPeers({
      ...options,
      opened: (pair, link) => this.add(pair.peer, pair.pairId, link),
      closed: (pair) => this.drop(pair.peer, pair.pairId),
    });
  }

  getView = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private snapshot(): ViewerSwarmView {
    return {
      enabled: this.enabled,
      uploadMbps: this.declared,
      defaultOff: this.defaultOff,
    };
  }

  private publish() {
    this.view = this.snapshot();
    for (const listener of this.listeners) listener();
  }

  setUploadMbps = (mbps: number) => {
    if (![0, 10, 30, 50, 100].includes(mbps) || mbps === this.declared) return;
    this.declared = mbps;
    this.defaultOff = null;
    this.saveUpload?.(mbps);
    if (mbps === 0) this.setRate(0, "manual");
    this.publish();
  };

  /** WebSocket 驗證完成（每次重連都是新的 connId）：房主已開散布就重新查核配對。 */
  auth(self: string) {
    this.peers.auth(self);
    this.peers.setEnabled(this.enabled);
  }

  handleSignal(message: ServerMessage) {
    if (
      message.type === "swarm:paired" ||
      message.type === "swarm:unpaired" ||
      message.type === "swarm:valid" ||
      message.type === "peer:signal"
    )
      this.peers.receive(message);
  }

  /** 自己的 WebSocket 斷線或重連：關閉所有收看者之間的連線（swarm-signaling.md §6）。散布開關跟著房主的 `pt-ctl`。 */
  reset() {
    this.peers.reset();
  }

  attach(binding: Binding) {
    this.binding = binding;
    return () => {
      if (this.binding !== binding) return;
      this.setEnabled(false);
      this.configure(-1, 0);
      this.binding = null;
    };
  }

  configure(config: number, bitrate: number) {
    if (this.config === config) return;
    this.config = config;
    this.bitrate = bitrate;
    this.samples = [];
    this.assignments.clear();
    this.cache.reset(config);
    this.upload.reset(config);
  }

  onHost(message: HostMessage) {
    switch (message.type) {
      case "swarmMode":
        return this.setEnabled(message.on);
      case "pairHint":
        return this.peers.hint(message);
      case "grant":
        return this.upload.grant(message);
      case "revoke":
        return this.upload.revoke(message.grantId);
      case "edge":
        return this.upload.edgeRate(message.to, message.edgeRateBps);
      case "rate": {
        const receiver = this.binding?.receiver();
        if (message.config === this.config && message.epoch === receiver?.epoch)
          receiver.updateEdgeRates(message.edges);
        return;
      }
      case "drop":
        this.blocked.set(message.peer, Infinity);
        this.binding?.receiver()?.retireSource(message.peer);
        return;
      case "audit": {
        const piece = this.cache.get(message);
        const chunk = this.binding?.hostChunk() ?? 0;
        if (
          !piece ||
          chunk <= FRAME_HEADER_BYTES ||
          !this.binding?.audit(
            framePiece(
              {
                config: message.config,
                index: message.index,
                track: message.track,
                kind: FrameKind.audit,
                piece: message.piece,
                reqId: message.auditId,
              },
              piece,
              chunk,
            ),
          )
        )
          this.binding?.send({ type: "auditNack", auditId: message.auditId });
        return;
      }
      case "seg":
        if (message.config === this.config && message.sources)
          this.assignments.set(message.index, message.sources);
        return;
    }
  }

  /**
   * 這一段這一軌該向誰要：有效的收看者來源照房主指派；其他塊（指派給房主、來源已封鎖、
   * 指派已過期或連線不在、沒被指派到）一律向房主要（附錄 F §2）。沒有指派時 null（全部向房主要）。
   */
  routes = (track: TrackId, index: number): RequestSource[] | null => {
    if (!this.enabled) return null;
    const current = this.assignments.get(index);
    if (!current) return null;
    const count = pieceCount(
      this.binding?.segments().get(index)?.get(track)?.size ?? 0,
    );
    const now = this.binding?.hostClock() ?? Infinity;
    const offers: RequestSource[] = [];
    const fromPeers = new Set<number>();
    for (const route of current) {
      if (route.track !== track || !("grantId" in route)) continue;
      const pieces: [number, number] = [
        route.pieces[0],
        Math.min(route.pieces[1], count),
      ];
      if (
        pieces[0] >= pieces[1] ||
        route.expiresAt <= now ||
        !this.channels.has(route.from) ||
        (this.blocked.get(route.from) ?? 0) > clock()
      )
        continue;
      for (let p = pieces[0]; p < pieces[1]; p++) fromPeers.add(p);
      offers.push({
        ...route,
        pieces,
        firstAt:
          route.firstAt -
          (this.binding?.offset() ?? 0) -
          performance.timeOrigin,
      });
    }
    let run: [number, number] | null = null;
    for (let p = 0; p < count; p++) {
      if (fromPeers.has(p)) {
        run = null;
        continue;
      }
      if (run) run[1]++;
      else offers.push({ from: "host", pieces: (run = [p, p + 1]) });
    }
    return offers;
  };

  sources = () => this.channels.size + 1;

  request(
    config: number,
    epoch: number,
    data: Parameters<ReceiverEnv["sendReq"]>[0],
  ): boolean {
    const from = data.source?.from;
    if (!from || from === "host") return false;
    const reception = this.channels.get(from);
    const grantId = data.source?.grantId;
    const { index, track, reqId, pieces } = data;
    if (
      reception &&
      grantId &&
      index !== null &&
      reception.link.control.readyState === "open"
    ) {
      reception.lastRequest = reqId;
      ptLog("swarm req", index, track, pieces);
      reception.link.control.send(
        JSON.stringify({
          type: "req",
          config,
          epoch,
          grantId,
          index,
          track,
          reqId,
          pieces,
        }),
      );
    }
    return true;
  }

  closeData(from: string) {
    this.channels.get(from)?.link.data.close();
  }

  cancel(reqId: number, source?: RequestSource, drain?: boolean): boolean {
    if (!source || source.from === "host") return false;
    const control = this.channels.get(source.from)?.link.control;
    if (control?.readyState === "open")
      control.send(
        JSON.stringify({
          type: "cancel",
          reqId,
          ...(drain ? { drain: true } : {}),
        }),
      );
    return true;
  }

  replace = (
    request: Parameters<NonNullable<ReceiverEnv["replaceSource"]>>[0],
  ) => {
    const { source, index, track, reason, piece, urgent } = request;
    const grantId = source.grantId;
    const binding = this.binding;
    const epoch = binding?.receiver()?.epoch;
    if (!grantId || !binding || epoch === undefined) return;
    const { from } = source;
    ptLog("swarm replace", reason, index, track);
    if (reason === "hash" && piece !== undefined) {
      this.blocked.set(from, clock() + TEN_MINUTES);
      binding.send({
        type: "bad",
        peer: from,
        config: this.config,
        index,
        track,
        grantId,
        piece,
      });
    } else if (reason !== "hash") {
      binding.send({
        type: "where",
        config: this.config,
        index,
        track,
        grantId,
        epoch,
        reason,
      });
    }
    const current = this.assignments.get(index);
    if (!current) return;
    const remaining = current.filter(
      (r) => !("grantId" in r) || r.grantId !== grantId,
    );
    if (urgent || reason === "hash")
      remaining.push({ from: "host", track, pieces: source.pieces });
    this.assignments.set(index, remaining);
  };

  retain = (
    track: TrackId,
    index: number,
    piece: number,
    data: Uint8Array<ArrayBuffer>,
    size: number,
  ) => {
    const row = this.binding?.rows()[index];
    if (
      this.enabled &&
      row &&
      this.cache.retainVerified(
        { config: this.config, track, index, piece },
        data,
        size,
        row[0],
        row[1],
        clock(),
      )
    )
      this.upload.wake();
  };

  progress() {
    return this.upload.progress();
  }

  sample(
    E: number,
    ahead: number,
    downloading: boolean,
    receivedBytes: number,
  ) {
    if (!this.enabled || !this.binding) return;
    const now = clock();
    while (this.samples.length > 1 && this.samples[1]!.at <= now - 3000)
      this.samples.shift();
    const first = this.samples[0];
    const receivedBps =
      first && first.at < now
        ? (Math.max(0, receivedBytes - first.bytes) * 8000) / (now - first.at)
        : 0;
    this.samples.push({ at: now, bytes: receivedBytes });
    this.hiddenSince = document.hidden ? (this.hiddenSince ?? now) : null;
    this.slowSince =
      downloading && first && receivedBps < 0.9 * this.bitrate
        ? (this.slowSince ?? now)
        : null;
    if (ahead < 2) this.selfSuspended = true;
    else if (ahead >= 10) this.selfSuspended = false;
    if (this.hiddenSince !== null && now - this.hiddenSince >= 10_000)
      this.setRate(0, "background");
    else if (this.selfSuspended) this.setRate(0, "self");
    else
      this.setRate(
        this.declared /
          (ahead < 5 ||
          (this.slowSince !== null && now - this.slowSince >= 3000)
            ? 2
            : 1),
      );
    this.cache.expire(
      E - 10,
      E + leadSeconds(LEAD_BYTES_DEFAULT, this.bitrate),
      now,
    );
    if (this.effective > 0 && now - this.lastHave >= 500) {
      this.lastHave = now;
      const ranges = this.cache.have(
        (i) => [...(this.binding?.segments().get(i)?.keys() ?? [])],
        now,
      );
      this.binding.send({ type: "have", config: this.config, ranges });
    }
  }

  private setEnabled(on: boolean) {
    if (this.enabled === on) return;
    this.enabled = on;
    this.peers.setEnabled(on);
    this.reported = "";
    if (!on) {
      this.setRate(0);
      this.assignments.clear();
      this.cache.reset(this.config);
    } else {
      // 剛開始超前量不足，先回報「願意、暫停」，讓房主把我算進預算（附錄 D §7、§8）。
      this.effective = -1;
      this.setRate(0, this.declared > 0 ? "self" : "manual");
    }
    this.publish();
  }

  /** 回報 `relay`：暫停時仍帶自己選的頻寬，`reason` 說明原因（`self` 只是暫時）。 */
  private setRate(upMbps: number, reason?: string) {
    if (upMbps !== this.effective) {
      this.effective = upMbps;
      this.upload.setRate(upMbps * 500_000);
    }
    if (!this.enabled) return;
    const message = {
      type: "relay" as const,
      on: upMbps > 0,
      upMbps: upMbps > 0 ? upMbps : this.declared,
      ...(upMbps > 0 ? {} : { reason: reason ?? "manual" }),
    };
    const key = JSON.stringify(message);
    if (key === this.reported) return;
    this.reported = key;
    this.binding?.send(message);
  }

  private add(peer: string, pairId: number, link: SwarmLink) {
    const reception = { pairId, link, lastRequest: 0 };
    this.channels.set(peer, reception);
    const assembler = new PieceAssembler(
      64 * 1024,
      (header) =>
        this.binding
          ?.receiver()
          ?.target(header, (id) => id <= reception.lastRequest, peer) ?? {
          status: "stale",
        },
    );
    link.control.onmessage = ({ data }) => {
      const m = parseMessage(swarmControlSchema, data);
      if (!m) return link.control.close();
      if (m.type === "nack") this.binding?.receiver()?.nack(m.reqId);
      else this.upload.receive(peer, m);
    };
    link.data.onmessage = ({ data }) => {
      const drained = parseMessage(drainedSchema, data);
      if (drained) return this.binding?.drains.acknowledge(drained.reqId, peer);
      if (!(data instanceof ArrayBuffer)) return link.data.close();
      const result = assembler.push(data);
      if (result.type === "violation") link.data.close();
      if (result.type === "partial")
        this.binding?.receiver()?.progress(result.header.reqId);
      if (result.type === "piece" && result.header.config === this.config)
        this.binding?.piece(
          result.header,
          result.data as Uint8Array<ArrayBuffer>,
        );
    };
    ptLog("swarm peer open");
    this.upload.attach(peer, link);
    this.binding?.send({ type: "peerOpen", peer, pairId });
  }

  private drop(peer: string, pairId: number) {
    ptLog("swarm peer closed");
    if (this.channels.get(peer)?.pairId === pairId) {
      this.channels.delete(peer);
      this.upload.detach(peer);
      this.binding?.drains.close(peer);
      this.binding?.receiver()?.retireSource(peer, false);
    }
    this.binding?.send({ type: "peerClosed", peer, pairId });
  }
}
