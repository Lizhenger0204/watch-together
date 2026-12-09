import { expect, type Page } from "@playwright/test";
import { hostRoom, joinAndWatch } from "./passthrough-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// T-151 第四輪複審（協調者決定）：播放中只降不升（passthrough-transcode.md §5）。
// 保留真的轉碼、WebRTC、MSE 與介面，只注入第二層的影像預估與「經 TURN」的 candidate 類型。

type PlaybackEvent = { name: string; at: number; mode: "RTP" | "MSE" };

/** 房主的 TranscodeStore 改用可控的實測位元率：`window.setMeasuredRate(bps)` 觸發預估更新。 */
async function controlEstimate(host: Page) {
  await host.route(
    "**/src/features/passthrough/transcode/transcode-store.ts",
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const marker = "export class TranscodeStore";
      expect(body).toContain(marker);
      await route.fulfill({
        response,
        body:
          body.replace(marker, "class TranscodeStore") +
          `
export { TranscodeStore };
let activeStore;
let measured = 7_100_000;
const startMonitor = TranscodeStore.prototype.startMonitor;
TranscodeStore.prototype.startMonitor = function () {
  activeStore = this;
  return startMonitor.call(this);
};
Object.defineProperty(TranscodeStore.prototype, "measuredVideoBitrate", {
  get() { return measured; },
});
window.setMeasuredRate = (bps) => { measured = bps; activeStore.onBitrate(); };
`,
      });
    },
  );
}

/** 收看端回報自己這條連線經 TURN；房主端把第二位收看者的連線看成經 TURN。 */
async function markSecondPeerRelayed(host: Page, relay: Page) {
  await relay.addInitScript(() => {
    const original = RTCIceTransport.prototype.getSelectedCandidatePair;
    RTCIceTransport.prototype.getSelectedCandidatePair = function () {
      const pair = original.call(this);
      return pair?.local && pair.remote
        ? ({
            local: { type: "relay" },
            remote: { type: pair.remote.type },
          } as RTCIceCandidatePair)
        : pair;
    };
  });
  await host.addInitScript(() => {
    let index = 0;
    const peers = new WeakMap<RTCIceTransport, number>();
    const original = RTCIceTransport.prototype.getSelectedCandidatePair;
    RTCIceTransport.prototype.getSelectedCandidatePair = function () {
      const pair = original.call(this);
      if (!pair?.local || !pair.remote) return pair;
      if (!peers.has(this)) peers.set(this, ++index);
      return peers.get(this) === 2
        ? ({
            local: { type: "host" },
            remote: { type: "relay" },
          } as RTCIceCandidatePair)
        : pair;
    };
  });
}

test("第二層預估在 8.30 ↔ 7.00 Mbps 間來回：經 TURN 的收看者只降一次、維持即時轉播且持續播放，直連留在轉碼", async ({
  newRoomPage,
}) => {
  test.setTimeout(90_000);
  const [host, direct, relay] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await controlEstimate(host);
  await markSecondPeerRelayed(host, relay);
  const invite = await hostRoom(host, undefined, () =>
    setRoomQuality(host, { level: "標準" }),
  );
  await joinAndWatch(direct, invite, "直連");
  await joinAndWatch(relay, invite, "中繼");

  const video = relay.locator("video");
  await video.evaluate((v: HTMLVideoElement) => {
    const w = window as Window & { playbackEvents?: PlaybackEvent[] };
    w.playbackEvents = [];
    for (const name of ["emptied", "playing"])
      v.addEventListener(name, () =>
        w.playbackEvents!.push({
          name,
          at: performance.now(),
          mode: v.srcObject ? "RTP" : "MSE",
        }),
      );
  });
  const setRate = (bps: number) =>
    host.evaluate((value) => {
      (
        window as unknown as { setMeasuredRate(bps: number): void }
      ).setMeasuredRate(value);
    }, bps);
  const mode = () =>
    video.evaluate((v: HTMLVideoElement) => ({
      mode: v.srcObject ? "RTP" : "MSE",
      playing: !v.paused && v.readyState >= 3 && v.videoWidth > 0,
    }));

  await expect.poll(mode).toEqual({ mode: "MSE", playing: true });
  await setRate(8_300_000);
  await expect.poll(mode).toEqual({ mode: "RTP", playing: true });
  for (let cycle = 0; cycle < 2; cycle++) {
    await setRate(7_000_000);
    await setRate(8_300_000);
  }
  await setRate(7_000_000);
  // 回落後仍是 RTP，而且畫面持續前進（沒有再換回 MSE）。
  const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(before + 2);
  await expect.poll(mode).toEqual({ mode: "RTP", playing: true });
  await expect(direct.getByTestId("viewer-tier")).toHaveText("轉碼");

  const events = await relay.evaluate(
    () =>
      (window as unknown as { playbackEvents: PlaybackEvent[] }).playbackEvents,
  );
  // 只有第一次降層時從 MSE 換到 RTP；之後沒有任何回到 MSE 的切換。
  expect(
    events.filter((e) => e.mode === "MSE" && e.name === "emptied"),
  ).toEqual([]);
  expect(
    events.filter((e) => e.mode === "RTP" && e.name === "emptied"),
  ).toHaveLength(1);
});
