import { expect, type Page } from "@playwright/test";

declare global {
  interface Window {
    observedPeers: RTCPeerConnection[];
  }
}

export async function observePeers(page: Page) {
  await page.addInitScript(() => {
    window.observedPeers = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) {
        super(config);
        window.observedPeers.push(this);
      }
    };
  });
}

/**
 * 房主拿掉 WebCodecs 編碼器 ⇒ 第二層不可用，P2P 收看者走第三層 RTP（要在 `goto` 之前呼叫）。
 * T-152 起開關關閉時 P2P 預設走第二層，專門驗第三層即時轉播（編碼參數、codec、track 交接）的測試要先呼叫。
 */
export async function forceLiveTier(page: Page) {
  await page.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
}

export async function expectPeers(page: Page, open: number, created?: number) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        open: window.observedPeers.filter(
          (pc) => pc.signalingState !== "closed",
        ).length,
        created: window.observedPeers.length,
      })),
    )
    .toMatchObject(created === undefined ? { open } : { open, created });
}

async function playbackSample(page: Page) {
  return page.locator("video").evaluate((video: HTMLVideoElement) => {
    const quality = video.getVideoPlaybackQuality();
    return {
      frames: quality.totalVideoFrames - quality.droppedVideoFrames,
      time: video.currentTime,
      playing: !video.paused && video.videoWidth > 0,
    };
  });
}

export async function expectPlaying(...pages: Page[]) {
  await Promise.all(
    pages.map(async (page) => {
      // 換片、重播時播放器可能仍顯示上一格，須等到取樣後連續呈現多格。
      await expect
        .poll(async () => (await playbackSample(page)).playing)
        .toBe(true);
      const before = await playbackSample(page);
      await expect
        .poll(async () => {
          const now = await playbackSample(page);
          return {
            playing: now.playing,
            timeAdvanced: now.time > before.time + 0.25,
            framesAdvanced: now.frames >= before.frames + 8,
          };
        })
        .toEqual({ playing: true, timeAdvanced: true, framesAdvanced: true });
    }),
  );
}

type AudioSample =
  | { kind: "rtp"; packets: number; energy: number }
  | { kind: "mse"; buffered: number; decoded: number };

function receivedAudio(page: Page): Promise<AudioSample | null> {
  return page.locator("video").evaluate(async (video: HTMLVideoElement) => {
    const stream = video.srcObject;
    if (stream instanceof MediaStream) {
      const track = stream.getAudioTracks()[0];
      if (track?.readyState !== "live" || track.muted) return null;
      const receiver = window.observedPeers
        .filter((pc) => pc.connectionState === "connected")
        .flatMap((pc) => pc.getReceivers())
        .find((item) => item.track === track);
      const report = await receiver?.getStats();
      for (const stat of report?.values() ?? []) {
        if (stat.type === "inbound-rtp" && stat.kind === "audio") {
          return {
            kind: "rtp" as const,
            packets: Number(stat.packetsReceived),
            energy: Number(stat.totalAudioEnergy),
          };
        }
      }
      return null;
    }
    if (video.src.startsWith("blob:")) {
      const decoded = Number(
        (
          video as HTMLVideoElement & {
            webkitAudioDecodedByteCount?: number;
          }
        ).webkitAudioDecodedByteCount ?? 0,
      );
      const buffered =
        video.buffered.length > 0
          ? video.buffered.end(video.buffered.length - 1)
          : 0;
      return { kind: "mse" as const, buffered, decoded };
    }
    return null;
  });
}

function hasAudioReady(sample: AudioSample | null): boolean {
  if (!sample) return false;
  return sample.kind === "rtp" ? sample.packets > 0 : sample.buffered > 0;
}

export async function expectAudioPlaying(...pages: Page[]) {
  await Promise.all(
    pages.map(async (page) => {
      await expect
        .poll(async () => hasAudioReady(await receivedAudio(page)), {
          timeout: 20_000,
        })
        .toBe(true);
      const before = await receivedAudio(page);
      expect(before).not.toBeNull();
      await expect
        .poll(
          async () => {
            const now = await receivedAudio(page);
            if (!now || !before) return false;
            if (now.kind === "rtp" && before.kind === "rtp") {
              return now.packets > before.packets && now.energy > before.energy;
            }
            if (now.kind === "mse") {
              const prev = before.kind === "mse" ? before.decoded : 0;
              return now.decoded > prev;
            }
            return false;
          },
          {
            timeout: 20_000,
            message: "播放器的音軌持續收到含聲音的封包或 MSE 音訊解碼前進",
          },
        )
        .toBe(true);
    }),
  );
}

export async function beginWatching(page: Page) {
  const start = page.getByRole("button", { name: /點擊開始觀看/ });
  await expect(start).toBeVisible();
  // 等媒體確實到達（第三層 RTP 或第二層 MSE），避免還沒接上就檢查 paused 而誤判通過。
  await expect
    .poll(async () => hasAudioReady(await receivedAudio(page)), {
      timeout: 20_000,
    })
    .toBe(true);
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("paused", true);
  await start.click();
  await expect(video).toHaveJSProperty("muted", false);
  await expectAudioPlaying(page);
}
