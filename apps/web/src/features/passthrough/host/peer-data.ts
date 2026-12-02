import type { HostPeerLink, RtcDataChannel } from "../../transport";
import type { PeerEnv } from "./peer-session-types";
import { DataSender, type SendRequest } from "./sender";

export class HostPeerData {
  private channel: RtcDataChannel | null = null;
  sender: DataSender | null = null;

  constructor(
    private readonly link: HostPeerLink,
    private readonly env: Pick<PeerEnv, "clock" | "paceSwarm">,
    private readonly audit: (data: unknown, chunk: number) => void,
  ) {}

  start(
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
      );
      sender.setPauseFilter(permits);
      channel.onmessage = ({ data }) => this.audit(data, chunk);
      channel.onopen = () => sender.wake();
      this.channel = channel;
      this.sender = sender;
    }
    const sender = this.sender!;
    sender.cancelWhere(() => true);
    sender.capBps = capBps;
    sender.setMode("fill");
    sender.setGate(gateOpen);
  }

  close() {
    this.sender?.stop();
    this.sender = null;
    const channel = this.channel;
    this.channel = null;
    if (!channel) return;
    // 停送可能截斷小塊；退到第三層後不沿用舊組裝器所在的資料頻道。
    channel.onopen = null;
    channel.onmessage = null;
    channel.close();
  }
}
