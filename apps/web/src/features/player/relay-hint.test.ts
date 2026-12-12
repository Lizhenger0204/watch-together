import type { Quality } from "@project/shared";
import { expect, it } from "vitest";
import { formatMbps, relayHintText } from "./relay-hint";

// ADR 0007 附錄 H 的收看端提示（passthrough.md §9）。
const quality = (level: Quality["level"]): Quality => ({
  height: 1080,
  level,
  fps: 30,
});
const PREFIX = "你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為";

it("shows nothing unless relayed in tier 2 or 3", () => {
  expect(relayHintText(null, { quality: null, videoHeight: 0 })).toBeNull();
});

it("uses the host's config for tier 2", () => {
  expect(
    relayHintText(
      { tier: "transcode", height: 1080, videoBitrate: 8_000_000 },
      { quality: quality("source"), videoHeight: 720 },
    ),
  ).toBe(`${PREFIX} 1080P・8 Mbps（轉碼）。`);
  expect(
    relayHintText({ tier: "transcode" }, { quality: null, videoHeight: 0 }),
  ).toBe(`${PREFIX}轉碼。`);
});

it("uses the frame height and the 8 Mbps-capped room target for tier 3", () => {
  const live = { tier: "live" } as const;
  expect(
    relayHintText(live, { quality: quality("ultra"), videoHeight: 1080 }),
  ).toBe(`${PREFIX} 1080P・上限 8 Mbps（即時轉播）。`);
  expect(
    relayHintText(live, { quality: quality("standard"), videoHeight: 720 }),
  ).toBe(`${PREFIX} 720P・上限 4 Mbps（即時轉播）。`);
  // 房間畫質是「原片」：收看端拿不到片源位元率。
  expect(
    relayHintText(live, { quality: quality("source"), videoHeight: 0 }),
  ).toBe(`${PREFIX} 上限 8 Mbps（即時轉播）。`);
});

it("formats megabits with at most one decimal", () => {
  expect(formatMbps(8_000_000)).toBe("8 Mbps");
  expect(formatMbps(7_500_000)).toBe("7.5 Mbps");
});
