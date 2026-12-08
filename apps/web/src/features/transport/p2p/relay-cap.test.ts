import { RELAY_MAX_BITRATE, type EncodingTarget } from "@project/shared";
import { expect, it, vi } from "vitest";
import type { FakeRtcRtpSender } from "../common/rtc-fake";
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

// ADR 0007 附錄 H（T-148）：開原片直送時，經 TURN 的收看者影像 maxBitrate ≤ 8 Mbps；
// 判定與原片閘門共用 link.path()。
useRtcFakes();

const target = (maxBitrate: number): EncodingTarget => ({
  targetHeight: 1080,
  minBitrate: 3_000_000,
  maxBitrate,
  maxFramerate: 30,
});

async function connected(quality: EncodingTarget, passthrough = true) {
  const links: HostPeerLink[] = [];
  const h = makeHost(new MediaStream([track("video", 1080), track("audio")]), {
    quality,
    ...(passthrough
      ? { passthrough: { onPeerLink: (link) => links.push(link) } }
      : {}),
  });
  await h.host.start();
  h.signal.request();
  await flush();
  answerHost(h.signal);
  await flush();
  const pc = h.connections[0]!;
  pc.selectedPair = { local: "host", remote: "srflx" };
  pc.setIceConnectionState("connected");
  await flush();
  const sender = pc.getTransceivers()[0]!.sender as unknown as FakeRtcRtpSender;
  const bitrate = () => sender.getParameters().encodings[0]?.maxBitrate;
  const relay = async (on: boolean) => {
    pc.fireSelectedCandidatePairChange(
      on
        ? { local: "relay", remote: "host" }
        : { local: "host", remote: "srflx" },
    );
    await flush();
  };
  return { ...h, pc, links, bitrate, relay };
}

it("caps a relayed viewer at 8 Mbps and restores the room quality when the path is direct again", async () => {
  const h = await connected(target(15_000_000));
  expect(h.bitrate()).toBe(15_000_000);
  await h.relay(true);
  expect(h.links[0]!.path()).toBe("relay");
  expect(h.bitrate()).toBe(RELAY_MAX_BITRATE);
  await h.relay(false);
  expect(h.links[0]!.path()).toBe("direct");
  expect(h.bitrate()).toBe(15_000_000);
});

it("keeps the cap through quality changes, track replacement and an ICE restart", async () => {
  const h = await connected(target(15_000_000));
  await h.relay(true);
  await h.host.setQuality(target(40_000_000));
  expect(h.bitrate()).toBe(RELAY_MAX_BITRATE);
  h.host.replaceTrack("video", track("video", 720));
  await flush();
  expect(h.bitrate()).toBe(RELAY_MAX_BITRATE);
  // ICE restart：路徑變 unknown，沿用上一次的判斷（restart offer 也照上限套用）。
  h.pc.setIceConnectionState("failed");
  await flush();
  expect(h.links[0]!.path()).toBe("unknown");
  expect(h.bitrate()).toBe(RELAY_MAX_BITRATE);
  // 不在 relay 時，改畫質照房間設定。
  h.pc.setIceConnectionState("connected");
  await h.relay(false);
  await h.host.setQuality(target(25_000_000));
  expect(h.bitrate()).toBe(25_000_000);
});

it("leaves a room quality at or below 8 Mbps unchanged", async () => {
  const h = await connected(target(6_000_000));
  await h.relay(true);
  expect(h.bitrate()).toBe(6_000_000);
});

it("does not change the current behaviour when passthrough is off", async () => {
  const h = await connected(target(15_000_000), false);
  await h.relay(true);
  expect(h.bitrate()).toBe(15_000_000);
});

it("lets the viewer read its own path with the same rule and notifies changes", async () => {
  const links: ViewerPeerLink[] = [];
  const v = makeViewer({
    passthrough: { onPeerLink: (link) => links.push(link) },
  });
  await v.viewer.start();
  v.signal.deliver("host", { type: "offer", negotiationId: "A", sdp: sdp() });
  await flush();
  const link = links[0]!;
  const changes = vi.fn();
  link.onPathChange(changes);
  expect(link.path()).toBe("unknown");
  const pc = v.connections[0]!;
  pc.selectedPair = { local: "srflx", remote: "relay" };
  pc.setIceConnectionState("connected");
  expect(link.path()).toBe("relay");
  expect(changes).toHaveBeenCalled();
  changes.mockClear();
  pc.fireSelectedCandidatePairChange({ local: "host", remote: "srflx" });
  expect(link.path()).toBe("direct");
  expect(changes).toHaveBeenCalled();
  v.viewer.destroy();
});
