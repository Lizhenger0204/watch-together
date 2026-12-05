import { expect, it, vi } from "vitest";
import type { ViewerPeerLink } from "../../transport";
import { LEAD_BYTES_DEFAULT } from "../protocol/constants";
import { ViewerLinkSession } from "./link-session";

it("preserves the reduced quota across epochs and resets it only for a different config", () => {
  vi.stubGlobal("MediaSource", EventTarget);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  const closed = new AbortController();
  const link: ViewerPeerLink = {
    hostId: "host",
    onDataChannel: () => () => {},
    sctpMaxMessageSize: 65536,
    getStats: async () => new Map() as unknown as RTCStatsReport,
    path: () => "direct",
    onPathChange: () => () => {},
    closed: closed.signal,
  };
  const session = new ViewerLinkSession(link, {
    video: () => null,
    armed: () => false,
    selfId: () => null,
    onTier: () => {},
    onBlocked: () => {},
  });
  const configure = (config: number) =>
    session["onConfig"]({
      type: "config",
      config,
      tier: "passthrough",
      video: { mime: "video/mp4", init: { size: 0, pieces: [] } },
    });
  try {
    configure(1);
    session["onQuota"]();
    expect(session["leadBytes"]).toBe(LEAD_BYTES_DEFAULT / 2);
    configure(1);
    expect(session["leadBytes"]).toBe(LEAD_BYTES_DEFAULT / 2);
    configure(2);
    expect(session["leadBytes"]).toBe(LEAD_BYTES_DEFAULT);
  } finally {
    closed.abort();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
