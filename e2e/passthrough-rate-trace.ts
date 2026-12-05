import type { Page } from "@playwright/test";

// BUG-006 收看端量測：每秒記錄 pt-data 收到的位元組、換算成「收到的媒體秒數」、超前量與掉幀。
// 媒體秒數 = 每幀酬載 ÷ 該時段所有軌的片段大小 × 時段長（大小與時段來自 `seg`／`segtable`），
// 所以「媒體秒數 ÷ 經過秒數」就是收到速率相對那幾段局部位元率 b_k 的倍數（附錄 C §4 條件 1）。

/** 雙水位的上限 `LEAD_S = min(20, 80 MiB × 8 / b)`（附錄 C §4）。 */
export const leadSeconds = (bitrate: number) =>
  bitrate > 0 ? Math.min(20, (80 * 1024 * 1024 * 8) / bitrate) : 20;

/** 已知的降層原因碼白名單（passthrough.md §7、§8）；不在清單的自由字串一律記為 `other`。 */
export const KNOWN_LIVE_REASONS = [
  "no-source",
  "budget",
  "codec",
  "relay",
  "entry",
  "caps",
  "chunk",
  "protocol",
  "ctl-closed",
  "silent",
  "quota",
  "pause",
  "host",
  "config",
  "timeout-hello",
  "timeout-probe",
  "timeout-path",
  "timeout-ready",
  "timeout-position",
  "timeout-transcode",
  "fail-mse",
  "fail-append",
  "fail-quota",
  "fail-position",
  "wait-wait-timeout",
  "wait-repeat",
  "room-quality",
  "transcode-pending",
  "transcode-decoder",
  "transcode-encoder",
  "transcode-error",
  "transcode-timeout",
  "transcode-trial-slow",
  "transcode-slow",
  "transcode-unavailable",
] as const;

export type RateSample = {
  at: number;
  bytes: number;
  media: number;
  /** 累計送出的媒體段 `req` 次數。 */
  reqs: number;
  tier: "pending" | "passthrough" | "transcode" | "live";
  /** 最近一則 `config` 編號（0 = 尚未收到）。 */
  config: number;
  /** 最近一則 `position` 的 `config:epoch`（收到新 `config` 到 `position` 前為 `${config}:pending`）。 */
  epoch: string;
  ahead: number;
  /** 收看端播放位置（秒）。 */
  time: number;
  dropped: number;
  frames: number;
  /** 累計 `waiting`（缺資料卡住）次數。 */
  stalls: number;
  /** 累計中斷事件次數（卡頓、重定位、開播後跳轉、降層／換 config、頻道關閉、fail／quota）。 */
  breaks: number;
  pace: "fill" | "steady" | "pause";
  paceChanges: number;
};

export type StartSnapshot = {
  ahead: number;
  time: number;
  end: number;
  at: number;
  mediaTime?: number;
};

export type RateTrace = {
  bitrate: number;
  /** 片段表最後一列的結束時間（秒）。 */
  duration: number;
  samples: RateSample[];
  /** 每次 `playing`（開播、跳轉後、卡住後恢復）當下的超前量與位置。 */
  starts: StartSnapshot[];
  watermarks: { at: number; ahead: number; bytes: number }[];
  /** 原片直送後首次 `requestVideoFrameCallback` 呈現新畫面當下的超前量與位置。 */
  firstFrame: StartSnapshot | null;
  /** 和仍有效的請求 piece 範圍重疊的新請求數（取消、nack、收齊後的補請不算）。 */
  dupReqs: number;
  silent: number;
  demotions: number;
  /** 降到第三層的已知原因碼（其餘歸 `other`，不輸出自由字串）。 */
  liveReasons: string[];
};

declare global {
  interface Window {
    ptRateTrace?: RateTrace;
  }
}

export async function installRateTrace(viewer: Page) {
  await viewer.addInitScript(
    (knownList: readonly string[]) => {
      const known = new Set(knownList);
      const PIECE_BYTES = 262_144;
      const trace: RateTrace = {
        bitrate: 0,
        duration: 0,
        samples: [],
        starts: [],
        watermarks: [],
        firstFrame: null,
        dupReqs: 0,
        silent: 0,
        demotions: 0,
        liveReasons: [],
      };
      window.ptRateTrace = trace;
      const rows = new Map<string, [number, number]>();
      const sizes = new Map<string, number[]>();
      type Active = {
        key: string;
        p0: number;
        p1: number;
        segSize: number;
        got: Set<number>;
      };
      const active = new Map<number, Active>();
      let bytes = 0;
      let media = 0;
      let reqs = 0;
      let stalls = 0;
      let breaks = 0;
      let tier: RateSample["tier"] = "pending";
      let config = 0;
      let epoch = "";
      let leadBytes = 80 * 1024 * 1024;
      let pace: RateSample["pace"] = "fill";
      let paceChanges = 0;
      const setPace = (next: RateSample["pace"]) => {
        if (pace !== next) paceChanges++;
        pace = next;
      };
      const pieceSizeOf = (segSize: number, piece: number) =>
        segSize > 0
          ? Math.min(PIECE_BYTES, Math.max(0, segSize - piece * PIECE_BYTES))
          : 0;
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (
        this: RTCDataChannel,
        data: unknown,
      ) {
        if (this.label === "pt-ctl" && typeof data === "string") {
          const m = JSON.parse(data) as {
            type?: string;
            reqId?: number;
            config?: number;
            epoch?: number;
            track?: number;
            index?: number | null;
            pieces?: [number, number];
            aheadSeconds?: number;
          };
          if (m.type === "req" && m.index != null && m.pieces) {
            reqs++;
            const key = `${m.config}:${m.epoch}:${m.track}:${m.index}`;
            const [p0, p1] = m.pieces;
            for (const a of active.values())
              if (a.key === key && a.p0 < p1 && p0 < a.p1) {
                trace.dupReqs++;
                break;
              }
            const segSize =
              sizes.get(`${m.config}:${m.index}`)?.[m.track!] ?? 0;
            active.set(m.reqId!, { key, p0, p1, segSize, got: new Set() });
          } else if (m.type === "ready") {
            active.clear();
          } else if (m.type === "cancel") {
            active.delete(m.reqId!);
          } else if (m.type === "fail" || m.type === "quota") {
            breaks++;
            if (m.type === "quota")
              leadBytes = Math.max(16 * 1024 * 1024, leadBytes / 2);
          } else if (
            m.type === "status" &&
            `${m.config}:${m.epoch}` === epoch &&
            typeof m.aheadSeconds === "number"
          ) {
            const high =
              trace.bitrate > 0
                ? Math.min(20, (leadBytes * 8) / trace.bitrate)
                : 20;
            const low = Math.min(10, high);
            trace.watermarks.push({
              at: performance.now(),
              ahead: m.aheadSeconds,
              bytes,
            });
            setPace(
              m.aheadSeconds >= high
                ? "pause"
                : m.aheadSeconds < low
                  ? "fill"
                  : "steady",
            );
          }
        }
        return send.call(this, data as never);
      } as typeof RTCDataChannel.prototype.send;
      const onControl = (data: string) => {
        const m = JSON.parse(data) as {
          type?: string;
          config?: number;
          epoch?: number;
          reqId?: number;
          tier?: string;
          bitrate?: number;
          reason?: string;
          first?: number;
          segs?: [number, number, number][];
          index?: number;
          tracks?: { track: number; size: number }[];
        };
        if (m.type === "config") {
          if (config !== 0 && (m.config !== config || m.tier !== tier))
            breaks++;
          if (
            m.tier === "live" ||
            m.tier === "transcode" ||
            m.tier === "passthrough"
          ) {
            if (tier === "passthrough" && m.tier !== tier) trace.demotions++;
            tier = m.tier;
          }
          if (typeof m.config === "number") {
            active.clear();
            if (m.config !== config) {
              leadBytes = 80 * 1024 * 1024;
              setPace("fill");
            }
            config = m.config;
            epoch = `${m.config}:pending`;
          }
          if (m.bitrate) trace.bitrate = m.bitrate;
          if (m.tier === "live") {
            const reason =
              typeof m.reason === "string" && known.has(m.reason)
                ? m.reason
                : "other";
            trace.liveReasons.push(reason);
            if (reason === "silent") trace.silent++;
          }
        } else if (m.type === "position") {
          const nextEpoch = `${m.config}:${m.epoch}`;
          if (
            epoch !== "" &&
            !epoch.endsWith(":pending") &&
            epoch !== nextEpoch
          )
            breaks++;
          if (typeof m.config === "number") config = m.config;
          if (epoch !== nextEpoch) setPace("fill");
          epoch = nextEpoch;
        } else if (m.type === "reposition") {
          breaks++;
        } else if (m.type === "nack") {
          active.delete(m.reqId!);
        } else if (m.type === "segtable" && m.segs) {
          m.segs.forEach(([s, e], i) => {
            rows.set(`${m.config}:${m.first! + i}`, [s, e]);
            trace.duration = Math.max(trace.duration, e);
          });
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
        const reqId = view.getUint32(12);
        const req = active.get(reqId);
        if (req) {
          const piece = view.getUint16(2);
          const end = view.getUint32(16) + payload;
          const need = pieceSizeOf(req.segSize, piece);
          if (need === 0 || end >= need) {
            req.got.add(piece);
            if (req.got.size >= req.p1 - req.p0) active.delete(reqId);
          }
        }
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
        channel.addEventListener("close", () => {
          if (channel.label === "pt-ctl" || channel.label === "pt-data")
            breaks++;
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
      const aheadOf = (video: HTMLVideoElement) => {
        for (let i = 0; i < video.buffered.length; i++)
          if (
            video.buffered.start(i) <= video.currentTime + 0.05 &&
            video.buffered.end(i) > video.currentTime
          )
            return video.buffered.end(i) - video.currentTime;
        return 0;
      };
      let lastTier = "";
      let localSilent = false;
      new MutationObserver(() => {
        const badge = document.querySelector('[data-testid="viewer-tier"]');
        const text = badge?.textContent ?? "";
        if (text === lastTier) return;
        lastTier = text;
        if (!localSilent && text.includes("控制頻道無回應")) {
          localSilent = true;
          if (trace.silent === 0) trace.silent++;
        }
      }).observe(document, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      const watched = new WeakSet<HTMLVideoElement>();
      const watchVideo = (video: HTMLVideoElement) => {
        if (watched.has(video) || !("requestVideoFrameCallback" in video))
          return;
        watched.add(video);
        const onFrame = (_now: number, meta: { mediaTime: number }) => {
          if (
            tier === "passthrough" &&
            !trace.firstFrame &&
            getComputedStyle(video).opacity !== "0"
          ) {
            trace.firstFrame = {
              at: performance.now(),
              ahead: aheadOf(video),
              time: video.currentTime,
              mediaTime: meta.mediaTime,
              end: trace.duration,
            };
          }
          if (!trace.firstFrame) video.requestVideoFrameCallback(onFrame);
        };
        video.requestVideoFrameCallback(onFrame);
      };
      document.addEventListener(
        "loadedmetadata",
        (event) => {
          const target = event.target;
          if (target instanceof HTMLVideoElement) watchVideo(target);
        },
        true,
      );
      document.addEventListener(
        "playing",
        (event) => {
          const video = event.target as HTMLVideoElement;
          watchVideo(video);
          if (tier === "passthrough")
            trace.starts.push({
              at: performance.now(),
              ahead: aheadOf(video),
              time: video.currentTime,
              end: trace.duration,
            });
        },
        true,
      );
      document.addEventListener(
        "waiting",
        () => {
          if (tier === "passthrough") {
            stalls++;
            breaks++;
          }
        },
        true,
      );
      document.addEventListener(
        "seeking",
        () => {
          if (tier === "passthrough" && trace.starts.length > 0) breaks++;
        },
        true,
      );
      setInterval(() => {
        const video = document.querySelector("video");
        if (video) watchVideo(video);
        const quality = video?.getVideoPlaybackQuality();
        trace.samples.push({
          at: performance.now(),
          bytes,
          media,
          reqs,
          tier,
          config,
          epoch,
          ahead: video ? aheadOf(video) : 0,
          time: video?.currentTime ?? 0,
          dropped: quality?.droppedVideoFrames ?? 0,
          frames: quality?.totalVideoFrames ?? 0,
          stalls,
          breaks,
          pace,
          paceChanges,
        });
      }, 1000);
    },
    [...KNOWN_LIVE_REASONS],
  );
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
  /** 本窗新增的媒體段請求數。 */
  reqs: number;
  /** 收看端播放位置前進的秒數、新增的影格數。 */
  played: number;
  frames: number;
  /** 視窗開始時的超前量（分辨快速補與穩態）。 */
  aheadStart: number;
  steady: boolean;
  ahead: number;
  dropped: number;
  tier: string;
};

/**
 * 以 `seconds` 秒為一窗彙整；`sliding` 時每個樣本起一窗。只取同一次連續的原片直送播放
 * （同一個 `config`、`epoch`、沒有降層、中間沒有中斷或卡頓事件）。
 */
export function rateWindows(
  trace: RateTrace,
  seconds: number,
  sliding = false,
): RateWindow[] {
  const pt = trace.samples;
  const out: RateWindow[] = [];
  const first = pt[0];
  if (!first) return out;
  for (let i = 0; i < pt.length;) {
    let j = i + 1;
    while (j < pt.length && (pt[j]!.at - pt[i]!.at) / 1000 < seconds - 0.2) j++;
    if (j >= pt.length) break;
    const a = pt[i]!;
    const b = pt[j]!;
    // 只算同一次連續播放：同一個 config 與已定位 epoch、沒有降層、沒有卡頓與中斷事件。
    const same =
      a.config > 0 &&
      a.epoch !== "" &&
      !a.epoch.endsWith(":pending") &&
      pt
        .slice(i, j + 1)
        .every(
          (s) =>
            s.tier === "passthrough" &&
            s.config === a.config &&
            s.epoch === a.epoch &&
            s.stalls === a.stalls &&
            s.breaks === a.breaks,
        );
    if (!same) {
      i++;
      continue;
    }
    const dt = (b.at - a.at) / 1000;
    const dBytes = b.bytes - a.bytes;
    const dMedia = b.media - a.media;
    out.push({
      t: (b.at - first.at) / 1000,
      recvBps: (dBytes * 8) / dt,
      localBps: dMedia > 0 ? (dBytes * 8) / dMedia : 0,
      ratio: dMedia / dt,
      reqs: b.reqs - a.reqs,
      played: b.time - a.time,
      frames: b.frames - b.dropped - (a.frames - a.dropped),
      aheadStart: a.ahead,
      steady: a.pace === "steady" && a.paceChanges === b.paceChanges,
      ahead: b.ahead,
      dropped: b.dropped,
      tier: b.tier,
    });
    i = sliding ? i + 1 : j;
  }
  return out;
}
