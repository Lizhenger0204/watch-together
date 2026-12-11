import { expect, it } from "vitest";
import { TWCC_ANSWER } from "../common/answer-tuning.fixtures";
import { TARGETS } from "../common/encoding.fixtures";
import { flush, makeHost, useRtcFakes } from "./test-fixtures";

useRtcFakes();

// 第三層保底下限（streaming.md §2）：直播中畫質改變使送出高度跨級距時，
// 同一條連線重新協商，讓 answer SDP 換成新級距的 x-google-min-bitrate。

const UHD = {
  targetHeight: null,
  minBitrate: 9_000_000,
  maxBitrate: 45_000_000,
  maxFramerate: null,
};

function answer(h: ReturnType<typeof makeHost>) {
  const { negotiationId } = h.signal.description("offer");
  h.signal.deliver("viewer", {
    type: "answer",
    negotiationId,
    sdp: TWCC_ANSWER,
  });
}

function offers(h: ReturnType<typeof makeHost>) {
  return h.signal.sendSignal.mock.calls.filter(
    ([, data]) => data.type === "offer",
  ).length;
}

async function connected() {
  const h = makeHost();
  await h.host.start();
  h.signal.request();
  await flush();
  answer(h);
  await flush();
  const pc = h.connections[0]!;
  pc.setIceConnectionState("connected");
  await flush();
  return { ...h, pc };
}

it("1080P → 原片（4K 片源）：重新協商一次，下限從 3000 換成 9000 kbps", async () => {
  const h = await connected();
  expect(h.pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=3000");
  expect(offers(h)).toBe(1);

  await h.host.setQuality(UHD);
  await flush();
  expect(offers(h)).toBe(2);
  expect(h.pc.offerOptions).toEqual([{}, {}]);
  expect(h.connections).toHaveLength(1);
  answer(h);
  await flush();
  expect(h.pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=9000");

  // 同一級距內只改上限：不再協商（上限由 setParameters 套用）。
  await h.host.setQuality({ ...UHD, maxBitrate: 32_000_000 });
  await flush();
  expect(offers(h)).toBe(2);
});

it("級距不變（1080P 標準 → 1080P 高）不重新協商", async () => {
  const h = await connected();
  await h.host.setQuality(TARGETS.high);
  await flush();
  expect(offers(h)).toBe(1);
});

it("直連 ↔ TURN（啟用第二層協定）：4K 下限 9000 → 經 TURN min(9000, 8000) → 回直連升回 9000", async () => {
  const h = makeHost(undefined, {
    quality: UHD,
    passthrough: { onPeerLink: () => {} },
  });
  await h.host.start();
  h.signal.request();
  await flush();
  answer(h);
  await flush();
  const pc = h.connections[0]!;
  pc.selectedPair = { local: "host", remote: "srflx" };
  pc.setIceConnectionState("connected");
  await flush();
  expect(pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=9000");

  pc.fireSelectedCandidatePairChange({ local: "relay", remote: "host" });
  await flush();
  expect(offers(h)).toBe(2);
  answer(h);
  await flush();
  expect(pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=8000");

  pc.fireSelectedCandidatePairChange({ local: "host", remote: "srflx" });
  await flush();
  expect(offers(h)).toBe(3);
  answer(h);
  await flush();
  expect(pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=9000");
});

it("1080P 經 TURN：下限仍是 3000（低於 8 Mbps 上限，不重新協商）", async () => {
  const h = makeHost(undefined, { passthrough: { onPeerLink: () => {} } });
  await h.host.start();
  h.signal.request();
  await flush();
  answer(h);
  await flush();
  const pc = h.connections[0]!;
  pc.selectedPair = { local: "host", remote: "srflx" };
  pc.setIceConnectionState("connected");
  await flush();
  pc.fireSelectedCandidatePairChange({ local: "relay", remote: "host" });
  await flush();
  expect(offers(h)).toBe(1);
  expect(pc.remoteDescription?.sdp).toContain("x-google-min-bitrate=3000");
});
