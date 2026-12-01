import { beforeEach, describe, expect, it } from "vitest";
import {
  passthroughUploadPreference,
  resetMemoryStorage,
} from "../../../lib/storage";
import {
  FakeRtcDataChannel,
  linkFakeChannels,
} from "../../transport/common/data-channel-fake";
import type { ViewerPeerLink } from "../../transport";
import { PassthroughViewer } from "./engine";

function connectViewer() {
  const viewer = new PassthroughViewer();
  const closed = new AbortController();
  let deliver!: (channel: FakeRtcDataChannel) => void;
  const link: ViewerPeerLink = {
    hostId: "host",
    onDataChannel(handler) {
      deliver = handler as (channel: FakeRtcDataChannel) => void;
      return () => {};
    },
    sctpMaxMessageSize: 65536,
    getStats: async () => new Map() as unknown as RTCStatsReport,
    path: () => "direct",
    onPathChange: () => () => {},
    closed: closed.signal,
  };
  viewer.hook.onPeerLink(link);
  return { viewer, closed, deliver };
}

describe("PassthroughViewer liveReason & upload preference", () => {
  beforeEach(() => {
    resetMemoryStorage();
  });

  it("keeps liveReason null when host never opens pt-ctl", () => {
    const { viewer } = connectViewer();
    expect(viewer.getTier()).toBe("pending");
    expect(viewer.getLiveReason()).toBeNull();
  });

  it("records host-provided reason when falling directly from pending to live", () => {
    const { viewer, deliver } = connectViewer();
    const hostCtl = new FakeRtcDataChannel("pt-ctl");
    const viewerCtl = new FakeRtcDataChannel("pt-ctl");
    deliver(viewerCtl);
    linkFakeChannels(hostCtl, viewerCtl);

    hostCtl.send(
      JSON.stringify({
        type: "config",
        config: 1,
        tier: "live",
        reason: "budget",
      }),
    );
    expect(viewer.getTier()).toBe("live");
    expect(viewer.getLiveReason()).toBe("budget");

    // 房主更新原因時同步更新顯示。
    hostCtl.send(
      JSON.stringify({
        type: "config",
        config: 2,
        tier: "live",
        reason: "no-source",
      }),
    );
    expect(viewer.getLiveReason()).toBe("no-source");
  });

  it("records ctl-closed when pt-ctl closes", () => {
    const { viewer, deliver } = connectViewer();
    const hostCtl = new FakeRtcDataChannel("pt-ctl");
    const viewerCtl = new FakeRtcDataChannel("pt-ctl");
    deliver(viewerCtl);
    linkFakeChannels(hostCtl, viewerCtl);

    viewerCtl.close();
    expect(viewer.getTier()).toBe("live");
    expect(viewer.getLiveReason()).toBe("ctl-closed");
  });

  it("persists valid passthrough upload bandwidth choices in storage", () => {
    expect(passthroughUploadPreference.get()).toBe(100);
    passthroughUploadPreference.set(500);
    expect(passthroughUploadPreference.get()).toBe(500);
    passthroughUploadPreference.set(999);
    expect(passthroughUploadPreference.get()).toBe(100);
  });
});
