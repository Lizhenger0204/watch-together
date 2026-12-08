// engine.fallback.test.ts 與 engine.switch.test.ts 共用：假的轉碼倉庫、房間目標與收看者握手。
import type { HostMessage } from "../protocol/messages";
import type { TranscodeStore } from "../transcode/transcode-store";
import type { PassthroughHost } from "./engine";
import { harness, hello } from "./peer-session.fixtures";

export async function waitFor<T extends HostMessage["type"]>(
  list: HostMessage[],
  type: T,
  from = 0,
  predicate?: (m: Extract<HostMessage, { type: T }>) => boolean,
): Promise<Extract<HostMessage, { type: T }>> {
  for (let i = 0; i < 60; i++) {
    for (let j = from; j < list.length; j++) {
      const m = list[j]!;
      if (
        m.type === type &&
        (!predicate || predicate(m as Extract<HostMessage, { type: T }>))
      )
        return m as Extract<HostMessage, { type: T }>;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${type}`);
}

export const tick = () => new Promise((r) => setTimeout(r, 10));

export function fakeStore(opts: {
  trialSpeed?: number;
  trialError?: Error;
  /** 手動結束試轉（測試試轉期間的行為）。 */
  gate?: Promise<void>;
}) {
  let slowCb: (() => void) | null = null;
  const store = {
    mime: 'video/mp4; codecs="avc1.640028"',
    tracks: () => [0, 1] as (0 | 1)[],
    size: () => 1024,
    init: async () => ({ bytes: new Uint8Array(8), pieces: ["a"] }),
    segment: async () => ({ bytes: new Uint8Array(1024), pieces: ["b"] }),
    trial: async () => {
      await opts.gate;
      if (opts.trialError) throw opts.trialError;
      return opts.trialSpeed ?? 2.0;
    },
    diagnostics: {
      width: 16,
      height: 16,
      decoder: "hardware",
      encoder: "hardware",
      mode: "quantizer",
      qp: 26,
    },
    measuredVideoBitrate: null,
    actualBitrateBps: null,
    close: () => {},
    get onTooSlow() {
      return slowCb;
    },
    set onTooSlow(cb: (() => void) | null) {
      slowCb = cb;
    },
    onRegenerate: null as (() => void) | null,
    onBitrate: null as ((bps: number | null) => void) | null,
  };
  return {
    store: store as unknown as TranscodeStore,
    triggerSlow: () => slowCb?.(),
  };
}

export const BELOW = {
  targetHeight: 16,
  level: "standard" as const,
  allowOriginal: true,
  maxBitrate: 1_000,
};
export const ORIGINAL = {
  targetHeight: null,
  level: "source" as const,
  allowOriginal: true,
  maxBitrate: 40e6,
};

/** 開一位收看者並回報能解所有 probe 的格式，回傳收到的 `config`。 */
export async function joinViewer(host: PassthroughHost, from = 0) {
  const h = harness("direct");
  host.hook.onPeerLink(h.link);
  h.send(hello);
  return { h, config: await answerUntilConfig(h, from) };
}

export async function answerUntilConfig(
  h: ReturnType<typeof harness>,
  from = 0,
) {
  for (let i = 0; i < 5; i++) {
    const next = await Promise.race([
      waitFor(h.received, "config", from),
      waitFor(h.received, "probe", from),
    ]);
    if (next.type === "config") return next;
    from = h.received.indexOf(next) + 1;
    h.send({
      type: "probeResult",
      config: next.config,
      video: true,
      audio: true,
    });
  }
  throw new Error("no config");
}

export const probedOriginal = (list: HostMessage[], from = 0) =>
  list
    .slice(from)
    .some((m) => m.type === "probe" && (m.video ?? "").includes("hev1."));
