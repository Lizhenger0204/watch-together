import type { HostPeerLink, RtcDataChannel } from "../../transport";
import type { PeerEnv, PeerSource } from "./peer-session-types";
import { DataSender, type SendRequest } from "./sender";
import {
  exceedsTarget,
  sourceQuality,
  type RoomTarget,
} from "./source-quality";

type ConfigQuality = ReturnType<typeof sourceQuality> & { config: number };

export class HostPeerData {
  private channel: RtcDataChannel | null = null;
  sender: DataSender | null = null;
  private quality: ConfigQuality | null = null;
  private previous: ConfigQuality | null = null;
  draining = false;

  private get activeQuality() {
    const config = this.sender?.activeConfig;
    if (this.quality?.config === config) return this.quality;
    if (this.previous?.config === config) return this.previous;
    return null;
  }

  exceeds(target: RoomTarget, sourceVideoCap?: number): boolean {
    const active = this.activeQuality;
    return (
      (active !== null && exceedsTarget(active, target, sourceVideoCap)) ||
      (this.quality !== null &&
        exceedsTarget(this.quality, target, sourceVideoCap))
    );
  }

  drain() {
    this.draining = true;
    this.sender?.cancelWhere(() => true);
  }

  constructor(
    private readonly link: HostPeerLink,
    private readonly env: Pick<PeerEnv, "clock" | "paceSwarm" | "countSent">,
    private readonly audit: (data: unknown, chunk: number) => void,
    private readonly onStall: () => void,
  ) {}

  start(
    source: PeerSource,
    chunk: number,
    capBps: number,
    gateOpen: boolean,
    permits: (request: SendRequest) => boolean,
  ) {
    if (
      !this.channel ||
      this.channel.readyState === "closed" ||
      this.channel.readyState === "closing"
    ) {
      this.close();
      const channel = this.link.openData();
      const sender = new DataSender(
        channel,
        chunk,
        this.env.clock,
        this.env.paceSwarm,
        this.link.control,
        this.env.countSent,
        this.onStall,
      );
      sender.setPauseFilter(permits);
      channel.onmessage = ({ data }) => this.audit(data, chunk);
      channel.onopen = () => sender.wake();
      this.channel = channel;
      this.sender = sender;
    }
    // 同一頻道換 config 時，舊小塊可能跨過新握手。保留它的畫質至收尾。
    this.previous = this.activeQuality;
    this.quality = {
      config: source.config,
      ...sourceQuality(source.model, source),
    };
    this.draining = false;
    const sender = this.sender!;
    sender.cancelWhere(() => true);
    sender.capBps = capBps;
    sender.setMode("fill");
    sender.setGate(gateOpen);
  }

  close() {
    this.sender?.stop();
    this.sender = null;
    this.quality = this.previous = null;
    const channel = this.channel;
    this.channel = null;
    if (!channel) return;
    // 停送可能截斷小塊；退到第三層後不沿用舊組裝器所在的資料頻道。
    channel.onopen = null;
    channel.onmessage = null;
    channel.close();
  }
}
