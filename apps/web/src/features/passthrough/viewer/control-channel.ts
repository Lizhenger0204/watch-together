/**
 * 收看端 `pt-ctl` 控制頻道封裝（附錄 B §4）：處理開啟、關閉、可替換訊息的背壓佇列
 * 與 JSON 驗證。從 `link-session.ts` 拆出，維持單檔精簡。
 */
import type { RtcDataChannel } from "../../transport";
import {
  PieceAssembler,
  type FrameHeader,
  type FrameTarget,
} from "../protocol/frame";
import {
  hostMessageSchema,
  parseMessage,
  REPLACEABLE,
  type HostMessage,
  type ViewerMessage,
} from "../protocol/messages";
import { drainedSchema } from "../protocol/swarm-messages";

const HIGH_WATER_BYTES = 16 * 1024;

export class ViewerControlChannel {
  private channel: RtcDataChannel | null = null;
  private pending = new Map<string, ViewerMessage>();
  private assemblers = new Map<RtcDataChannel, PieceAssembler>();

  attach(
    channel: RtcDataChannel,
    handlers: {
      onOpen(): void;
      onMessage(message: HostMessage): void;
      onInvalid(): void;
      onClose(): void;
    },
  ) {
    this.channel = channel;
    this.pending.clear();
    channel.onmessage = (event) => {
      const m = parseMessage(hostMessageSchema, event.data);
      if (!m) handlers.onInvalid();
      else handlers.onMessage(m);
    };
    channel.onclose = () => handlers.onClose();
    channel.onbufferedamountlow = () => this.flush();
    channel.bufferedAmountLowThreshold = HIGH_WATER_BYTES;
    if (channel.readyState === "open") handlers.onOpen();
    else channel.onopen = () => handlers.onOpen();
  }

  attachData(
    channel: RtcDataChannel,
    handlers: {
      target(header: FrameHeader): FrameTarget;
      onProgress?(header: FrameHeader): void;
      onDrained?(reqId: number): void;
      onClose?(): void;
      onPiece(header: FrameHeader, data: Uint8Array<ArrayBuffer>): void;
      onViolation(reason: string): void;
    },
  ) {
    const assembler = new PieceAssembler(64 * 1024, (header) =>
      handlers.target(header),
    );
    this.assemblers.set(channel, assembler);
    channel.onmessage = (event) => {
      const drained = parseMessage(drainedSchema, event.data);
      if (drained) return handlers.onDrained?.(drained.reqId);
      if (!(event.data instanceof ArrayBuffer))
        return handlers.onViolation("protocol");
      const result = assembler.push(event.data);
      if (result.type === "violation")
        return handlers.onViolation(`protocol-${result.reason}`);
      if (result.type === "partial") handlers.onProgress?.(result.header);
      if (result.type === "piece")
        handlers.onPiece(result.header, result.data as Uint8Array<ArrayBuffer>);
    };
    channel.onclose = () => {
      this.assemblers.delete(channel);
      if (this.assemblers.size === 0) handlers.onClose?.();
    };
  }

  closeData() {
    for (const channel of this.assemblers.keys()) channel.close();
  }

  dataChannels(): Iterable<RtcDataChannel> {
    return this.assemblers.keys();
  }

  send(message: ViewerMessage) {
    const channel = this.channel;
    if (!channel || channel.readyState !== "open") return;
    if (
      REPLACEABLE.has(message.type) &&
      channel.bufferedAmount > HIGH_WATER_BYTES
    ) {
      this.pending.set(message.type, message);
      return;
    }
    channel.send(JSON.stringify(message));
  }

  private flush() {
    const queued = [...this.pending.values()];
    this.pending.clear();
    for (const message of queued) this.send(message);
  }
}
