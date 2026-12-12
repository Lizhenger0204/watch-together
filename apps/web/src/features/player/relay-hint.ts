import {
  RELAY_MAX_BITRATE,
  resolveQuality,
  type Quality,
} from "@project/shared";
import type { RelayInfo } from "../passthrough/viewer/engine";

/** `8000000` → `8 Mbps`、`7500000` → `7.5 Mbps`。 */
export function formatMbps(bps: number): string {
  return `${Number((bps / 1e6).toFixed(1))} Mbps`;
}

/**
 * 經 TURN 觀看時的提示（ADR 0007 附錄 H、passthrough.md §9）。
 * 第二層用房主 `config` 的高度與影像位元率；第三層的解析度取畫面高度、位元率顯示「上限 X Mbps」：
 * X = `min(房間畫質換算位元率, 8 Mbps)`。T-154 起房主端還會套原片百分比上限，收看端不知道原片位元率，
 * 所以只能顯示上限；房間畫質是「原片」時顯示「上限 8 Mbps」。
 */
export function relayHintText(
  relay: RelayInfo | null,
  input: { quality: Quality | null; videoHeight: number },
): string | null {
  if (!relay) return null;
  let height: number | undefined;
  let bitrate: string | undefined;
  if (relay.tier === "transcode") {
    height = relay.height;
    if (relay.videoBitrate)
      bitrate = formatMbps(Math.min(relay.videoBitrate, RELAY_MAX_BITRATE));
  } else {
    height = input.videoHeight > 0 ? input.videoHeight : undefined;
    if (!input.quality || input.quality.level === "source") {
      bitrate = `上限 ${formatMbps(RELAY_MAX_BITRATE)}`;
    } else {
      const targetBps = resolveQuality(
        input.quality,
        null,
        height ?? null,
      ).maxBitrate;
      bitrate = `上限 ${formatMbps(Math.min(targetBps, RELAY_MAX_BITRATE))}`;
    }
  }
  const quality = [height ? `${height}P` : null, bitrate]
    .filter(Boolean)
    .join("・");
  const kind = relay.tier === "transcode" ? "轉碼" : "即時轉播";
  const change = quality ? ` ${quality}（${kind}）` : kind;
  return `你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為${change}。`;
}
