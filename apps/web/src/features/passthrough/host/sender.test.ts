import { expect, it } from "vitest";
import { FakeRtcDataChannel } from "../../transport/common/data-channel-fake";
import { DataSender } from "./sender";

it.each(["cancel", "close and reopen"])(
  "drops old data after %s while waiting for the channel to drain",
  async (operation) => {
    const channel = new FakeRtcDataChannel("pt-data");
    channel.open();
    channel.bufferedAmount = 2 * 1024 * 1024;
    const sender = new DataSender(channel, 65536, {
      now: () => 0,
      sleep: () => new Promise(() => {}),
    });
    const enqueue = (reqId: number) =>
      sender.enqueue({
        reqId,
        config: 1,
        index: 0,
        track: 0,
        start: 0,
        pieces: [0, 1],
        load: async () => ({ bytes: new Uint8Array(1024), pieces: [] }),
      });
    enqueue(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.onbufferedamountlow).not.toBeNull();
    if (operation === "cancel") sender.cancel(1);
    else {
      sender.setGate(false);
      sender.setGate(true);
    }
    channel.drain();
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.sent).toHaveLength(0);

    enqueue(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.sent).toHaveLength(1);
    expect(sender.sentBytes).toBe(1024);
  },
);
