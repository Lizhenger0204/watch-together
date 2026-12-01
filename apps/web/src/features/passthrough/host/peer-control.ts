/**
 * 房主端 `pt-ctl` 控制頻道封裝（附錄 B §4）：處理背壓佇列、JSON 驗證與開啟／關閉事件。
 * 從 `peer-session.ts` 拆出，維持單檔精簡。
 */
import type { RtcDataChannel } from "../../transport";
import {
  parseMessage,
  REPLACEABLE,
  viewerMessageSchema,
  type HostMessage,
  type ViewerMessage,
} from "../protocol/messages";

const HIGH_WATER_BYTES = 16 * 1024;

export class HostControlChannel {
  private pending = new Map<string, HostMessage>();

  constructor(
    private readonly channel: RtcDataChannel,
    handlers: {
      onOpen(): void;
      onMessage(message: ViewerMessage): void;
      onInvalid(): void;
      onClose(): void;
    },
  ) {
    channel.onmessage = (event) => {
      const m = parseMessage(viewerMessageSchema, event.data);
      if (!m) handlers.onInvalid();
      else handlers.onMessage(m);
    };
    channel.onclose = () => handlers.onClose();
    channel.onopen = () => handlers.onOpen();
    channel.onbufferedamountlow = () => this.flush();
    channel.bufferedAmountLowThreshold = HIGH_WATER_BYTES;
    if (channel.readyState === "open") handlers.onOpen();
  }

  get open(): boolean {
    return this.channel.readyState === "open";
  }

  send(message: HostMessage) {
    if (this.channel.readyState !== "open") return;
    if (
      REPLACEABLE.has(message.type) &&
      this.channel.bufferedAmount > HIGH_WATER_BYTES
    ) {
      this.pending.set(message.type, message);
      return;
    }
    this.channel.send(JSON.stringify(message));
  }

  private flush() {
    const queued = [...this.pending.values()];
    this.pending.clear();
    for (const message of queued) this.send(message);
  }
}
