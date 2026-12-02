import type { Page } from "@playwright/test";

// BUG-006 收看端量測：每秒記錄 pt-data 收到的位元組、換算成「收到的媒體秒數」、超前量與掉幀。
// 媒體秒數 = 每幀酬載 ÷ 該時段所有軌的片段大小 × 時段長（大小與時段來自 `seg`／`segtable`），
// 所以「媒體秒數 ÷ 經過秒數」就是收到速率相對那幾段局部位元率 b_k 的倍數（附錄 C §4 條件 1）。

export type RateSample = {
  at: number;
  bytes: number;
  media: number;
  tier: string;
  ahead: number;
  dropped: number;
  frames: number;
  /** 累計「已要但沒有任何位元組在途」的秒數（房主沒東西可送）。 */
  idle: number;
};

export type RateTrace = {
  bitrate: number;
  samples: RateSample[];
  dupReqs: number;
  silent: number;
  liveReasons: string[];
};

declare global {
  interface Window {
    ptRateTrace?: RateTrace;
  }
}

export async function installRateTrace(viewer: Page) {
  await viewer.addInitScript(() => {
    const trace: RateTrace = {
      bitrate: 0,
      samples: [],
      dupReqs: 0,
      silent: 0,
      liveReasons: [],
    };
    window.ptRateTrace = trace;
    const rows = new Map<string, [number, number]>();
    const sizes = new Map<string, number[]>();
    const reqs = new Set<string>();
    let bytes = 0;
    let media = 0;
    let requested = 0;
    let idle = 0;
    let tier = "pending";
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (
      this: RTCDataChannel,
      data: unknown,
    ) {
      if (this.label === "pt-ctl" && typeof data === "string") {
        const m = JSON.parse(data) as Record<string, unknown>;
        if (m.type === "req" && m.index !== null) {
          const key = JSON.stringify([
            m.config,
            m.epoch,
            m.track,
            m.index,
            m.pieces,
          ]);
          if (reqs.has(key)) trace.dupReqs++;
          reqs.add(key);
          const size = sizes.get(`${m.config}:${m.index}`)?.[m.track as number];
          const [p0, p1] = m.pieces as [number, number];
          if (size)
            requested += Math.max(
              0,
              Math.min(size, p1 * 262_144) - p0 * 262_144,
            );
        }
      }
      return send.call(this, data as never);
    } as typeof RTCDataChannel.prototype.send;
    const onControl = (data: string) => {
      const m = JSON.parse(data) as {
        type?: string;
        config?: number;
        tier?: string;
        bitrate?: number;
        reason?: string;
        first?: number;
        segs?: [number, number, number][];
        index?: number;
        tracks?: { track: number; size: number }[];
      };
      if (m.type === "config") {
        tier = m.tier ?? tier;
        if (m.bitrate) trace.bitrate = m.bitrate;
        if (m.tier === "live") {
          trace.liveReasons.push(m.reason ?? "");
          if (m.reason === "silent") trace.silent++;
        }
      } else if (m.type === "segtable" && m.segs) {
        m.segs.forEach(([s, e], i) =>
          rows.set(`${m.config}:${m.first! + i}`, [s, e]),
        );
      } else if (m.type === "seg" && m.tracks) {
        const list: number[] = [];
        for (const t of m.tracks) list[t.track] = t.size;
        sizes.set(`${m.config}:${m.index}`, list);
      }
    };
    const onData = (data: ArrayBuffer) => {
      if (data.byteLength <= 20) return;
      const view = new DataView(data);
      const payload = data.byteLength - 20;
      if (view.getUint8(0) === 3) return; // 抽查
      bytes += payload;
      if (view.getUint8(0) !== 2) return;
      const key = `${view.getUint32(4)}:${view.getUint32(8)}`;
      const row = rows.get(key);
      const total = (sizes.get(key) ?? []).reduce((a, b) => a + (b ?? 0), 0);
      if (row && total > 0) media += (payload / total) * (row[1] - row[0]);
    };
    const hook = (channel: RTCDataChannel) => {
      channel.addEventListener("message", (event) => {
        const data = (event as MessageEvent).data as unknown;
        if (channel.label === "pt-data" && data instanceof ArrayBuffer)
          onData(data);
        else if (channel.label === "pt-ctl" && typeof data === "string")
          onControl(data);
      });
    };
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(Target, args, newTarget) {
        const pc = Reflect.construct(
          Target,
          args,
          newTarget,
        ) as RTCPeerConnection;
        pc.addEventListener("datachannel", (e) => hook(e.channel));
        return pc;
      },
    });
    setInterval(() => {
      if (tier === "passthrough" && requested - bytes <= 0) idle += 0.05;
    }, 50);
    setInterval(() => {
      const video = document.querySelector("video");
      let ahead = 0;
      if (video)
        for (let i = 0; i < video.buffered.length; i++)
          if (
            video.buffered.start(i) <= video.currentTime + 0.05 &&
            video.buffered.end(i) > video.currentTime
          )
            ahead = video.buffered.end(i) - video.currentTime;
      const quality = video?.getVideoPlaybackQuality();
      trace.samples.push({
        at: performance.now(),
        bytes,
        media,
        tier,
        ahead,
        dropped: quality?.droppedVideoFrames ?? 0,
        frames: quality?.totalVideoFrames ?? 0,
        idle,
      });
    }, 1000);
  });
}

export function readRateTrace(viewer: Page) {
  return viewer.evaluate(() => window.ptRateTrace!);
}

export type RateWindow = {
  /** 視窗結束距第一個原片直送樣本的秒數。 */
  t: number;
  recvBps: number;
  /** 這個視窗收到的那幾段的局部位元率（位元組 ÷ 媒體秒數）。 */
  localBps: number;
  /** 收到速率 ÷ 局部位元率 = 每秒收到的媒體秒數。 */
  ratio: number;
  ahead: number;
  dropped: number;
  tier: string;
};

/** 以 `seconds` 秒為一窗（原片直送期間）彙整；`sliding` 時每個樣本起一窗。 */
export function rateWindows(
  trace: RateTrace,
  seconds: number,
  sliding = false,
): RateWindow[] {
  const pt = trace.samples.filter((s) => s.tier === "passthrough");
  const out: RateWindow[] = [];
  const first = pt[0];
  if (!first) return out;
  for (let i = 0; i < pt.length;) {
    let j = i + 1;
    while (j < pt.length && (pt[j]!.at - pt[i]!.at) / 1000 < seconds - 0.2) j++;
    if (j >= pt.length) break;
    const a = pt[i]!;
    const b = pt[j]!;
    const dt = (b.at - a.at) / 1000;
    const dBytes = b.bytes - a.bytes;
    const dMedia = b.media - a.media;
    out.push({
      t: (b.at - first.at) / 1000,
      recvBps: (dBytes * 8) / dt,
      localBps: dMedia > 0 ? (dBytes * 8) / dMedia : 0,
      ratio: dMedia / dt,
      ahead: b.ahead,
      dropped: b.dropped,
      tier: b.tier,
    });
    i = sliding ? i + 1 : j;
  }
  return out;
}
