import { ptLog } from "../protocol/debug";
import { DataSender } from "../host/sender";
import {
  FRAME_HEADER_BYTES,
  localChunkLimit,
  negotiatedChunk,
} from "../protocol/constants";
import type { HostMessage, ViewerMessage } from "../protocol/messages";
import type { SwarmControl } from "../protocol/swarm-messages";
import type { PieceAddress, SwarmCache } from "./cache";
import type { SwarmLink } from "./peer";

type Grant = Extract<HostMessage, { type: "grant" }>;
type Request = Extract<SwarmControl, { type: "req" }>;
type Edge = {
  link: SwarmLink;
  sender: DataSender;
  chunk: number;
  limit: number;
  lastRequest: number;
};
type Upload = {
  grant: Grant;
  request: Request;
  next: number;
  sentBytes: number;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 只服務由房主核發的指派，在小塊邊界同時遵守每邊和總上傳配額。 */
export class SwarmUpload {
  private edges = new Map<string, Edge>();
  private grants = new Map<number, Grant>();
  private active = new Map<number, Upload>();
  private config = -1;
  private rateBps = 0;
  private vt = 0;

  constructor(
    private readonly options: {
      cache: SwarmCache;
      clock(): number;
      send(message: ViewerMessage): void;
      start(index: number): number | undefined;
    },
  ) {}

  reset(config: number) {
    this.config = config;
    for (const grant of this.grants.values()) this.revoke(grant.grantId);
  }

  setRate(bps: number) {
    if (this.rateBps === bps) return;
    this.rateBps = bps;
    if (bps <= 0) this.reset(this.config);
    for (const edge of this.edges.values())
      edge.sender.capBps = Math.min(edge.limit, bps);
  }

  attach(peer: string, link: SwarmLink) {
    this.detach(peer);
    const chunk = localChunkLimit(link.maxMessageSize);
    const sender = new DataSender(
      link.data,
      chunk,
      { now: performance.now.bind(performance), sleep },
      async (bytes) => {
        if (this.rateBps <= 0) return;
        const now = performance.now();
        const start = Math.max(this.vt, now - 50);
        this.vt = start + (bytes * 8000) / this.rateBps;
        if (start > now + 15) await sleep(start - now - 15);
      },
    );
    // 每筆指派以自己的 localBps（grant.edgeRateBps）配速；整條邊只在房主送 `edge` 時統一收斂上限，
    // 避免新 grant 覆蓋同邊已排隊段落的配額，同時在接收者進入穩態後立刻約束舊 grant。
    sender.setMode("steady");
    sender.capBps = this.rateBps > 0 ? this.rateBps : Infinity;
    this.edges.set(peer, {
      link,
      sender,
      chunk,
      limit: Infinity,
      lastRequest: 0,
    });
    this.sendPeer(link, { type: "hello", chunk });
  }

  detach(peer: string) {
    this.edges.get(peer)?.sender.stop();
    this.edges.delete(peer);
    for (const grant of this.grants.values())
      if (grant.to === peer) this.revoke(grant.grantId);
  }

  grant(grant: Grant) {
    if (
      grant.config !== this.config ||
      this.rateBps <= 0 ||
      this.expired(grant) ||
      !this.edges.has(grant.to)
    )
      return;
    this.grants.set(grant.grantId, grant);
    this.options.send({ type: "granted", grantId: grant.grantId });
  }

  edgeRate(to: string, edgeRateBps: number) {
    const edge = this.edges.get(to);
    if (!edge) return;
    edge.limit = edgeRateBps;
    edge.sender.capBps = Math.min(edgeRateBps, this.rateBps);
  }

  revoke(grantId: number) {
    const upload = this.active.get(grantId);
    if (upload)
      this.edges.get(upload.grant.to)?.sender.cancel(upload.request.reqId);
    this.active.delete(grantId);
    this.grants.delete(grantId);
  }

  receive(from: string, message: Exclude<SwarmControl, { type: "nack" }>) {
    const edge = this.edges.get(from);
    if (!edge) return;
    switch (message.type) {
      case "hello": {
        const chunk = negotiatedChunk(edge.chunk, message.chunk);
        if (chunk <= FRAME_HEADER_BYTES) return this.detach(from);
        edge.sender.setChunk(chunk);
        return;
      }
      case "req":
        return this.request(from, message, edge);
      case "cancel":
        if (message.drain) edge.sender.cancelAndDrain(message.reqId);
        else edge.sender.cancel(message.reqId);
        for (const [id, upload] of this.active)
          if (
            upload.grant.to === from &&
            upload.request.reqId === message.reqId
          ) {
            this.active.delete(id);
          }
    }
  }

  wake() {
    for (const edge of this.edges.values()) edge.sender.wake();
  }

  progress() {
    for (const grant of this.grants.values())
      if (this.expired(grant)) this.revoke(grant.grantId);
    return [...this.active.values()]
      .slice(0, 64)
      .map(({ grant, request, next, sentBytes }) => {
        let pendingBytes = 0;
        for (let p = next; p < request.pieces[1]; p++)
          pendingBytes +=
            this.options.cache.get(this.address(grant, p))?.byteLength ?? 0;
        return { grantId: grant.grantId, sentBytes, pendingBytes };
      });
  }

  private expired(grant: Grant) {
    return this.options.clock() >= grant.expiresAt;
  }

  private address(grant: Grant, piece: number): PieceAddress {
    return {
      config: grant.config,
      index: grant.index,
      track: grant.track,
      piece,
    };
  }

  private request(from: string, request: Request, edge: Edge) {
    const reject = (why = "grant") => {
      ptLog("swarm up nack", why, request.index, request.track);
      this.sendPeer(edge.link, { type: "nack", reqId: request.reqId });
    };
    if (request.reqId <= edge.lastRequest) return reject("reqId");
    edge.lastRequest = request.reqId;
    const grant = this.grants.get(request.grantId);
    const start = this.options.start(request.index);
    if (
      !grant ||
      this.rateBps <= 0 ||
      this.expired(grant) ||
      start === undefined ||
      grant.to !== from ||
      grant.config !== request.config ||
      grant.index !== request.index ||
      grant.track !== request.track ||
      request.pieces[0] < grant.pieces[0] ||
      request.pieces[1] > grant.pieces[1] ||
      this.active.has(grant.grantId)
    )
      return reject();
    ptLog("swarm up req", request.index, request.track, request.pieces);
    const upload = { grant, request, next: request.pieces[0], sentBytes: 0 };
    this.active.set(grant.grantId, upload);
    const loadPiece = (piece: number) =>
      this.options.cache.get(this.address(grant, piece));
    edge.sender.enqueue({
      ...request,
      start,
      localBps: grant.edgeRateBps,
      ready: (piece) => loadPiece(piece) !== undefined,
      loadPiece,
      expires: () => this.expired(grant) || !this.active.has(grant.grantId),
      sent: (bytes) => {
        upload.next++;
        upload.sentBytes += bytes;
        if (upload.next === request.pieces[1])
          this.active.delete(grant.grantId);
      },
    });
  }

  private sendPeer(link: SwarmLink, message: SwarmControl) {
    if (link.control.readyState === "open")
      link.control.send(JSON.stringify(message));
  }
}
