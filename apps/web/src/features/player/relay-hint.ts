import { RELAY_MAX_BITRATE, type Quality } from "@project/shared";
import type { RelayInfo } from "../passthrough/viewer/engine";

/** `8000000` → `8 Mbps`、`7500000` → `7.5 Mbps`。 */
export function formatMbps(bps: number): string {
  return `${Number((bps / 1e6).toFixed(1))} Mbps`;
}

/**
 * 經 TURN 觀看時的提示（ADR 0007 附錄 H、passthrough.md §9）。
 * 第二層用房主 `config` 的高度與影像位元率；第三層的解析度取畫面高度、位元率是
 * `min(房間畫質, 8 Mbps)` 的目標值，房間畫質是「原片」時顯示「上限 8 Mbps」。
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
    const room = input.quality?.bitrate;
    bitrate =
      typeof room === "number"
        ? formatMbps(Math.min(room, RELAY_MAX_BITRATE))
        : `上限 ${formatMbps(RELAY_MAX_BITRATE)}`;
  }
  const quality = [height ? `${height}P` : null, bitrate]
    .filter(Boolean)
    .join("・");
  const kind = relay.tier === "transcode" ? "轉碼" : "即時轉播";
  const change = quality ? ` ${quality}（${kind}）` : kind;
  return `你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為${change}。`;
}
