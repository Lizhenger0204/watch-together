import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, vi } from "vitest";
import {
  FakeRtcDataChannel,
  linkFakeChannels,
} from "../../transport/common/data-channel-fake";
import type { HostPeerLink } from "../../transport";
import { PASSTHROUGH_VERSION } from "../protocol/constants";
import type {
  HostMessage,
  StateMessage,
  ViewerMessage,
} from "../protocol/messages";
import { HostPeerSession, type PeerEnv, type PeerSource } from "./peer-session";
import { audioSegments, TrackSegmentStore } from "./segment-store";
import { openSource } from "./source-model";

// HostPeerSession 單元測試共用的假連線與片源。

export function fixture(name: string): Blob {
  return new Blob([readFileSync(resolve(process.cwd(), "e2e/fixtures", name))]);
}

export async function source(
  name = "h264-gop2-30s-aac.mp4",
): Promise<PeerSource> {
  const opened = await openSource(fixture(name));
  if (!opened.ok) throw new Error(opened.reason);
  const { model } = opened;
  const video = new TrackSegmentStore(
    model.video,
    model.plan.video,
    model.timeline.offset,
  );
  const audio = audioSegments(model);
  return {
    config: 1,
    model,
    bitrate: model.bitrate,
    videoMime: model.video.mime,
    store: {
      tracks: () => (audio ? [0, 1] : [0]),
      size: (track, index) => (track === 0 ? video : audio)?.size(index) ?? 0,
      init: (track) => (track === 0 ? video : audio!).init(),
      segment: (track, index) => (track === 0 ? video : audio!).segment(index),
    },
  };
}

export function harness(
  path: "direct" | "relay" | "unknown" = "direct",
  rate?: number | NonNullable<PeerEnv["budget"]>,
  extra: Partial<PeerEnv> = {},
) {
  const hostCtl = new FakeRtcDataChannel("pt-ctl");
  const viewerCtl = new FakeRtcDataChannel("pt-ctl");
  const received: HostMessage[] = [];
  const data: ArrayBuffer[] = [];
  viewerCtl.onmessage = (e) =>
    received.push(JSON.parse(e.data as string) as HostMessage);
  const lifetime = new AbortController();
  const paused: boolean[] = [];
  let mediaPaused = false;
  let currentPath = path;
  const pathHandlers = new Set<() => void>();
  const link: HostPeerLink = {
    memberId: "viewer",
    control: hostCtl,
    openData() {
      const host = new FakeRtcDataChannel("pt-data");
      const viewer = new FakeRtcDataChannel("pt-data");
      viewer.onmessage = (e) => data.push(e.data as ArrayBuffer);
      linkFakeChannels(host, viewer);
      return host;
    },
    async setMediaPaused(p) {
      mediaPaused = p;
      paused.push(p);
    },
    get mediaPaused() {
      return mediaPaused;
    },
    sctpMaxMessageSize: 65536,
    getStats: async () => new Map() as unknown as RTCStatsReport,
    path: () => currentPath,
    onPathChange: (h) => {
      pathHandlers.add(h);
      return () => pathHandlers.delete(h);
    },
    closed: lifetime.signal,
  };
  const tiers: string[] = [];
  const state: StateMessage = {
    type: "state",
    config: 1,
    seekId: 0,
    playing: true,
    ended: false,
    mediaTime: 0,
    hostClock: 0,
    rate: 1,
    seekTarget: 0,
    waitId: null,
    waitingFor: [],
  };
  const session = new HostPeerSession(link, {
    clock: { now: () => Date.now(), sleep: () => Promise.resolve() },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    hostClock: () => 0,
    state: () => state,
    budget:
      typeof rate === "function"
        ? rate
        : rate === undefined
          ? undefined
          : () => rate,
    onTier: (_id, tier, reason) =>
      tiers.push(reason ? `${tier}:${reason}` : tier),
    ...extra,
  });
  linkFakeChannels(hostCtl, viewerCtl);
  const send = (m: ViewerMessage) => viewerCtl.send(JSON.stringify(m));
  const setPath = (p: typeof currentPath) => {
    currentPath = p;
    for (const h of pathHandlers) h();
  };
  return {
    session,
    send,
    received,
    data,
    paused,
    tiers,
    setPath,
    viewerCtl,
    link,
    state,
  };
}

export const hello = {
  type: "hello",
  version: PASSTHROUGH_VERSION,
  chunk: 65536,
  caps: { mse: "mse", h264: true, platform: "test" },
} satisfies ViewerMessage;
// crypto.subtle 與 Blob 讀取走真的事件迴圈：讓 setImmediate 跑幾輪再推進假計時器。
export const flush = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(0);
  }
};
export const types = (m: HostMessage[]) => m.map((x) => x.type);
/** 等到某種訊息出現（封裝與雜湊走真的事件迴圈，忙碌時較慢）。 */
export async function until(
  received: HostMessage[],
  type: HostMessage["type"],
) {
  for (let i = 0; i < 50 && !received.some((m) => m.type === type); i++)
    await flush();
  expect(received.some((m) => m.type === type)).toBe(true);
}

/** 第一個分框抵達後把房主的資料頻道擋在背壓，直到測試排空。 */
export function holdAfterFirstFrame(channel: FakeRtcDataChannel) {
  const viewer = channel.peer!;
  const deliver = viewer.onmessage!;
  viewer.onmessage = (event) => {
    viewer.onmessage = deliver;
    channel.bufferedAmount = 512 * 1024;
    deliver(event);
  };
  return () => channel.drain();
}
