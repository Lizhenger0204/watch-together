import { expect, it, vi } from "vitest";
import { FakeRtcDataChannel } from "../common/data-channel-fake";
import type { HostPeerLink, ViewerPeerLink } from "../peer-link";
import {
  answerHost,
  flush,
  makeHost,
  makeViewer,
  sdp,
  track,
  useRtcFakes,
} from "./test-fixtures";

useRtcFakes();

async function hostWithLink() {
  const links: HostPeerLink[] = [];
  const video = track("video", 1080),
    audio = track("audio");
  const h = makeHost(new MediaStream([video, audio]), {
    passthrough: { onPeerLink: (link) => links.push(link) },
  });
  await h.host.start();
  h.signal.request();
  await flush();
  return { ...h, links, video, audio, pc: h.connections[0]! };
}

it("does not open a data channel or call a hook when passthrough is omitted", async () => {
  const h = makeHost();
  await h.host.start();
  h.signal.request();
  await flush();
  const pc = h.connections[0]!;
  expect(pc.dataChannels).toHaveLength(0);
  expect(h.signal.description("offer").type).toBe("offer");
  expect((h.signal.description("offer") as { sdp: string }).sdp).not.toContain(
    "m=application",
  );
});

it("opens pt-ctl before the first offer and hands the host a per-PC link", async () => {
  const h = await hostWithLink();
  expect(h.links).toHaveLength(1);
  const [link] = h.links;
  expect(link!.memberId).toBe("viewer");
  expect(link!.control.label).toBe("pt-ctl");
  expect(h.pc.dataChannels.map((c) => c.label)).toEqual(["pt-ctl"]);
  expect((h.signal.description("offer") as { sdp: string }).sdp).toContain(
    "m=application",
  );
  const data = link!.openData();
  expect(data.label).toBe("pt-data");
  expect(data.binaryType).toBe("arraybuffer");
  expect(link!.sctpMaxMessageSize).toBe(262144);
});

it("keeps both senders at null while media is paused, through track changes and quality changes, and restores the latest track", async () => {
  const h = await hostWithLink();
  answerHost(h.signal);
  await flush();
  h.pc.setIceConnectionState("connected");
  const [v, a] = h.pc.getTransceivers();
  expect(v!.sender.track).toBe(h.video);
  await h.links[0]!.setMediaPaused(true);
  expect(h.links[0]!.mediaPaused).toBe(true);
  expect(v!.sender.track).toBeNull();
  expect(a!.sender.track).toBeNull();
  const replay = track("video", 720);
  h.host.replaceTrack("video", replay);
  await h.host.setQuality(
    (await import("../common/encoding.fixtures")).TARGETS.smooth,
  );
  await flush();
  expect(v!.sender.track).toBeNull();
  await h.links[0]!.setMediaPaused(false);
  expect(v!.sender.track).toBe(replay);
  expect(a!.sender.track).toBe(h.audio);
});

it("retries both senders after a partial failure and shares one result between repeated calls", async () => {
  const h = await hostWithLink();
  answerHost(h.signal);
  await flush();
  h.pc.setIceConnectionState("connected");
  const [v, a] = h.pc.getTransceivers();
  const errors = vi.fn();
  h.host.onError(errors);
  const replace = vi
    .spyOn(v!.sender, "replaceTrack")
    .mockRejectedValueOnce(new Error("boom"));
  const first = h.links[0]!.setMediaPaused(true);
  const again = h.links[0]!.setMediaPaused(true);
  await expect(first).rejects.toBeTruthy();
  await expect(again).rejects.toBeTruthy();
  expect(errors).toHaveBeenCalledWith(
    expect.objectContaining({ code: "TRACK_ERROR" }),
  );
  expect(a!.sender.track).toBeNull(); // 音訊照樣停送
  expect(v!.sender.track).toBe(h.video);
  replace.mockRestore();
  await h.links[0]!.setMediaPaused(true);
  expect(v!.sender.track).toBeNull();
  expect(a!.sender.track).toBeNull();
});

it("does not let an older successful pause hide the latest failure (true → false → true)", async () => {
  const h = await hostWithLink();
  answerHost(h.signal);
  await flush();
  h.pc.setIceConnectionState("connected");
  const [, a] = h.pc.getTransceivers();
  const link = h.links[0]!;
  h.host.onError(() => {});
  const setParameters = a!.sender.setParameters.bind(a!.sender);
  let failNext = false;
  const spy = vi
    .spyOn(a!.sender, "setParameters")
    .mockImplementation(async (p) => {
      if (failNext) {
        failNext = false;
        throw new Error("boom");
      }
      return setParameters(p);
    });
  await link.setMediaPaused(true);
  await link.setMediaPaused(false);
  failNext = true;
  await expect(link.setMediaPaused(true)).rejects.toBeTruthy();
  const calls = spy.mock.calls.length;
  await link.setMediaPaused(true); // 最新一次失敗 ⇒ 同值再呼叫會重試，不會直接成功
  expect(spy.mock.calls.length).toBeGreaterThan(calls);
  expect(a!.sender.track).toBeNull();
});

it("handles overlapping true → false → true where only the last one fails", async () => {
  const h = await hostWithLink();
  answerHost(h.signal);
  await flush();
  h.pc.setIceConnectionState("connected");
  const [, a] = h.pc.getTransceivers();
  const link = h.links[0]!;
  h.host.onError(() => {});
  const original = a!.sender.setParameters.bind(a!.sender);
  let calls = 0;
  const spy = vi
    .spyOn(a!.sender, "setParameters")
    .mockImplementation(async (p) => {
      calls++;
      if (calls === 3) throw new Error("boom"); // 第三次請求的音訊更新失敗
      return original(p);
    });
  const results = await Promise.allSettled([
    link.setMediaPaused(true),
    link.setMediaPaused(false),
    link.setMediaPaused(true),
  ]);
  expect(results.map((r) => r.status)).toEqual([
    "fulfilled",
    "fulfilled",
    "rejected",
  ]);
  const before = spy.mock.calls.length;
  await link.setMediaPaused(true);
  expect(spy.mock.calls.length).toBeGreaterThan(before);
  expect(a!.sender.track).toBeNull();
});

it("reports the path for the passthrough gate: direct only when ICE is connected and neither end is relay", async () => {
  const h = await hostWithLink();
  const link = h.links[0]!;
  const changes = vi.fn();
  link.onPathChange(changes);
  expect(link.path()).toBe("unknown");
  answerHost(h.signal);
  await flush();
  h.pc.selectedPair = { local: "host", remote: "srflx" };
  h.pc.setIceConnectionState("connected");
  expect(link.path()).toBe("direct");
  h.pc.fireSelectedCandidatePairChange({ local: "relay", remote: "host" });
  expect(link.path()).toBe("relay");
  expect(changes).toHaveBeenCalled();
  h.pc.fireSelectedCandidatePairChange({ local: "host", remote: "host" });
  h.pc.setIceConnectionState("failed"); // 房主發起 ICE restart：建立 offer 的那一刻就關
  expect(link.path()).toBe("unknown");
});

it("keeps the same link across an ICE restart and aborts it when the peer is replaced", async () => {
  const h = await hostWithLink();
  answerHost(h.signal);
  await flush();
  h.pc.setIceConnectionState("connected");
  h.pc.setIceConnectionState("failed");
  await flush();
  answerHost(h.signal);
  await flush();
  expect(h.links).toHaveLength(1);
  expect(h.links[0]!.closed.aborted).toBe(false);
  h.signal.request();
  await flush();
  expect(h.links).toHaveLength(2);
  expect(h.links[0]!.closed.aborted).toBe(true);
  expect(() => h.links[0]!.openData()).toThrow();
  h.host.removePeer("viewer");
  expect(h.links[1]!.closed.aborted).toBe(true);
});

it("gives the viewer one link per PC that replays channels received before subscribing", async () => {
  const links: ViewerPeerLink[] = [];
  const v = makeViewer({
    passthrough: { onPeerLink: (link) => links.push(link) },
  });
  await v.viewer.start();
  v.signal.deliver("host", { type: "offer", negotiationId: "A", sdp: sdp() });
  await flush();
  expect(links).toHaveLength(1);
  expect(links[0]!.hostId).toBe("host");
  const pc = v.connections[0]!;
  const control = new FakeRtcDataChannel("pt-ctl");
  pc.fireDataChannel(control);
  const seen = vi.fn();
  links[0]!.onDataChannel(seen);
  expect(seen).toHaveBeenCalledWith(control);
  expect(control.binaryType).toBe("arraybuffer");
  const data = new FakeRtcDataChannel("pt-data");
  pc.fireDataChannel(data);
  expect(seen).toHaveBeenLastCalledWith(data);
  // ICE restart on the same session keeps the PC and the link.
  const restarted = sdp("100", "restarted").replace("100 1 IN", "100 2 IN");
  pc.setIceConnectionState("connected");
  v.signal.deliver("host", {
    type: "offer",
    negotiationId: "B",
    sdp: restarted,
  });
  await flush();
  expect(links).toHaveLength(1);
  // A new SDP session replaces the PC: the old link is aborted.
  v.signal.deliver("host", {
    type: "offer",
    negotiationId: "C",
    sdp: sdp("200"),
  });
  await flush();
  expect(links).toHaveLength(2);
  expect(links[0]!.closed.aborted).toBe(true);
  v.viewer.destroy();
  expect(links[1]!.closed.aborted).toBe(true);
});

it("does not hand the viewer a link when passthrough is omitted", async () => {
  const v = makeViewer();
  await v.viewer.start();
  v.signal.deliver("host", { type: "offer", negotiationId: "A", sdp: sdp() });
  await flush();
  expect(v.connections[0]!.ondatachannel).toBeNull();
});
