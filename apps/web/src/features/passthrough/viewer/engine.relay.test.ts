import { expect, it } from "vitest";
import {
  FakeRtcDataChannel,
  linkFakeChannels,
} from "../../transport/common/data-channel-fake";
import type { ViewerPeerLink } from "../../transport";
import { PassthroughViewer } from "./engine";

// ADR 0007 附錄 H（T-148）：收看端用自己對房主的路徑（與房主的閘門同一份判定）＋房主的 config 決定提示。
function setup(path: "direct" | "relay") {
  const viewer = new PassthroughViewer();
  let current: "direct" | "relay" | "unknown" = path;
  const pathHandlers = new Set<() => void>();
  const host = new FakeRtcDataChannel("pt-ctl");
  const control = new FakeRtcDataChannel("pt-ctl");
  const lifetime = new AbortController();
  const link: ViewerPeerLink = {
    hostId: "host",
    onDataChannel(handler) {
      handler(control);
      return () => {};
    },
    sctpMaxMessageSize: 65536,
    getStats: async () => new Map() as unknown as RTCStatsReport,
    path: () => current,
    onPathChange(handler) {
      pathHandlers.add(handler);
      return () => pathHandlers.delete(handler);
    },
    closed: lifetime.signal,
  };
  viewer.hook.onPeerLink(link);
  linkFakeChannels(host, control);
  return {
    viewer,
    send: (m: object) => host.send(JSON.stringify(m)),
    setPath(p: typeof current) {
      current = p;
      for (const h of pathHandlers) h();
    },
    destroy: () => {
      lifetime.abort();
      viewer.destroy();
    },
  };
}

it("reports a relayed tier-3 viewer and clears it when the path turns direct", () => {
  const t = setup("relay");
  try {
    expect(t.viewer.getRelay()).toBeNull(); // 房主還沒送 config
    t.send({ type: "config", config: 0, tier: "live", reason: "relay" });
    expect(t.viewer.getTier()).toBe("live");
    expect(t.viewer.getRelay()).toEqual({ tier: "live" });
    t.setPath("direct");
    expect(t.viewer.getRelay()).toBeNull();
    t.setPath("relay");
    expect(t.viewer.getRelay()).toEqual({ tier: "live" });
  } finally {
    t.destroy();
  }
});

it("shows nothing for a direct tier-3 viewer", () => {
  const t = setup("direct");
  try {
    t.send({ type: "config", config: 0, tier: "live", reason: "budget" });
    expect(t.viewer.getRelay()).toBeNull();
  } finally {
    t.destroy();
  }
});
