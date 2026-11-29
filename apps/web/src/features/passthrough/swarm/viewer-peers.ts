import type { ClientMessageOf, ServerMessageOf } from "@project/shared";
import type { PeerConnectionFactory } from "../../transport/common/rtc";
import { SwarmPeer, type SwarmLink } from "./peer";

export type SwarmClientMessage = ClientMessageOf<
  "swarm:hello" | "swarm:check" | "peer:signal"
>;
type PeerSignal = ServerMessageOf<"peer:signal">;
type Pair = { peer: string; pairId: number };
type Entry = Pair & { life: AbortController; rtc?: SwarmPeer };

const RECOVER_MS = 2_000;
const CHECK_MS = 30_000;
const MAX_PENDING = 128;

/** 已登入的收看者只依 WebSocket 授權建連，pt-ctl 的提示只觸發查核。 */
export class SwarmViewerPeers {
  private self: string | null = null;
  private enabled = false;
  private peers = new Map<string, Entry>();
  private pending: { message: PeerSignal; until: number }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly options: {
      send: (message: SwarmClientMessage) => boolean;
      iceServers: (signal: AbortSignal) => Promise<RTCIceServer[]>;
      opened: (pair: Pair, link: SwarmLink) => void;
      closed: (pair: Pair) => void;
      factory?: PeerConnectionFactory;
      now?: () => number;
    },
  ) {}

  auth(self: string) {
    this.reset();
    this.self = self;
    this.options.send({ type: "swarm:hello", version: 1 });
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled && this.self) {
      this.check();
      this.timer = setInterval(() => this.check(), CHECK_MS);
    } else {
      this.stopPeers();
    }
  }

  reset() {
    this.self = null;
    this.enabled = false;
    this.stopPeers();
  }

  private stopPeers() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.pending = [];
    for (const entry of this.peers.values()) this.close(entry);
  }

  hint(pair: Pair) {
    if (this.peers.get(pair.peer)?.pairId !== pair.pairId) this.check();
  }

  check() {
    if (this.enabled && this.self) this.options.send({ type: "swarm:check" });
  }

  receive(
    message: ServerMessageOf<
      "swarm:paired" | "swarm:unpaired" | "swarm:valid" | "peer:signal"
    >,
  ) {
    if (!this.self || !this.enabled) return;
    switch (message.type) {
      case "swarm:paired":
        void this.add(message);
        break;
      case "swarm:unpaired": {
        const entry = this.peers.get(message.peer);
        if (entry?.pairId === message.pairId) this.close(entry);
        break;
      }
      case "swarm:valid":
        for (const entry of this.peers.values()) {
          if (
            !message.pairs.some(
              (p) => p.peer === entry.peer && p.pairId === entry.pairId,
            )
          )
            this.close(entry);
        }
        for (const pair of message.pairs) void this.add(pair);
        break;
      case "peer:signal": {
        const entry = this.peers.get(message.from);
        if (entry?.pairId === message.pairId && entry.rtc)
          return entry.rtc.receive(message.data);
        this.prunePending();
        if (this.pending.length < MAX_PENDING)
          this.pending.push({ message, until: this.now() + RECOVER_MS });
        if (entry?.pairId !== message.pairId) this.check();
        break;
      }
    }
  }

  private now() {
    return (this.options.now ?? performance.now.bind(performance))();
  }

  private prunePending() {
    const now = this.now();
    this.pending = this.pending.filter(({ until }) => until > now);
  }

  private close(entry: Entry) {
    if (this.peers.get(entry.peer) !== entry) return;
    this.peers.delete(entry.peer);
    this.pending = this.pending.filter(
      ({ message }) =>
        message.from !== entry.peer || message.pairId !== entry.pairId,
    );
    entry.life.abort();
    entry.rtc?.close();
    this.options.closed(entry);
  }

  private async add(pair: Pair) {
    const self = this.self;
    if (!self || pair.peer === self) return;
    const current = this.peers.get(pair.peer);
    if (current && current.pairId >= pair.pairId) return;
    if (current) this.close(current);
    if (this.peers.size >= 3) return;
    const entry = {
      peer: pair.peer,
      pairId: pair.pairId,
      life: new AbortController(),
    } as Entry;
    this.peers.set(pair.peer, entry);
    try {
      const iceServers = await this.options.iceServers(entry.life.signal);
      if (entry.life.signal.aborted) return;
      entry.rtc = new SwarmPeer({
        self,
        peer: entry.peer,
        pairId: entry.pairId,
        iceServers,
        factory: this.options.factory,
        signal: (data) => {
          if (!entry.life.signal.aborted)
            this.options.send({
              type: "peer:signal",
              to: entry.peer,
              pairId: entry.pairId,
              data,
            });
        },
        opened: (link) => this.options.opened(entry, link),
        closed: () => this.close(entry),
      });
      this.prunePending();
      this.pending = this.pending.filter(({ message }) => {
        if (message.from !== entry.peer || message.pairId !== entry.pairId)
          return true;
        entry.rtc!.receive(message.data);
        return false;
      });
    } catch {
      this.close(entry);
    }
  }
}
