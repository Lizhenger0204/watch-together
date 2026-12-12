import { expect, type Page } from "@playwright/test";
import { submitJoin } from "./join-room";
import {
  beginWatching,
  expectPeers,
  expectPlaying,
  forceLiveTier,
  observePeers,
} from "./p2p-media";
import { playMovie, startLive } from "./p2p-room";
import { test } from "./room-pages";

// 讓 Chrome 房主頁可透過假裝置取得媒體權限，使 getStats() 暴露 encoderImplementation 與 powerEfficientEncoder。
test.use({
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
    ],
  },
});

declare global {
  interface Window {
    __diagMediaPermission?: MediaStream;
  }
}

/**
 * 模擬 Safari／WebKit 接收端 H.264 能力：只保留 Constrained Baseline（42e0xx）與
 * Constrained High（640cxx），移除 Chrome 排在第一位的 Baseline（4200xx）、Main（4d00xx）
 * 與 High（6400xx）。未修正時房主會對此收看者退回 42e01f（軟體 OpenH264），而對一般
 * Chrome 走 42001f（硬體 VideoToolbox），造成不同編碼器與約 1.6～2 倍位元率落差。
 */
async function restrictViewerToConstrainedBaseline(page: Page) {
  await page.addInitScript(() => {
    const origSetRemote = window.RTCPeerConnection.prototype
      .setRemoteDescription as (
      this: RTCPeerConnection,
      description: RTCSessionDescriptionInit,
    ) => Promise<void>;
    window.RTCPeerConnection.prototype.setRemoteDescription = async function (
      desc: RTCSessionDescriptionInit,
    ) {
      await origSetRemote.call(this, desc);
      if (desc?.type !== "offer") return;
      const recv = RTCRtpReceiver.getCapabilities("video")?.codecs ?? [];
      const isSafariH264 = (codec: RTCRtpCodec) => {
        if (codec.mimeType.toLowerCase() !== "video/h264") return false;
        const fmtp = (codec.sdpFmtpLine ?? "").toLowerCase();
        return (
          fmtp.includes("profile-level-id=42e0") ||
          fmtp.includes("profile-level-id=640c")
        );
      };
      // 依 Safari 實際接收端順序：只留 42e0xx／640cxx H.264 並排在最前，其餘非 H.264（VP8、rtx 等）在後。
      const safariLike = [
        ...recv.filter(isSafariH264),
        ...recv.filter(
          (codec) => codec.mimeType.toLowerCase() !== "video/h264",
        ),
      ];
      for (const transceiver of this.getTransceivers()) {
        if (transceiver.receiver.track?.kind === "video") {
          transceiver.setCodecPreferences(safariLike);
        }
      }
    };
  });
}

async function enableEncoderStats(host: Page) {
  await host.context().grantPermissions(["camera", "microphone"]);
  await host.evaluate(async () => {
    window.__diagMediaPermission = await navigator.mediaDevices.getUserMedia({
      video: true,
    });
  });
}

interface OutboundVideoSample {
  mimeType: string | null;
  sdpFmtpLine: string | null;
  encoderImplementation: string | null;
  powerEfficientEncoder: boolean | null;
  bytesSent: number;
  timestamp: number;
  frameHeight: number;
  framesPerSecond: number;
  maxBitrate: number | null;
  scaleResolutionDownBy: number | null;
}

function sampleHostOutboundVideos(host: Page): Promise<OutboundVideoSample[]> {
  return host.evaluate(async () => {
    const results: OutboundVideoSample[] = [];
    for (const pc of window.observedPeers) {
      if (pc.signalingState === "closed") continue;
      const report = await pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      for (const stat of report.values()) {
        byId.set(stat.id as string, stat as Record<string, unknown>);
      }
      let video: Record<string, unknown> | undefined;
      for (const stat of report.values()) {
        if (
          stat.type === "outbound-rtp" &&
          (stat.kind === "video" || stat.mediaType === "video")
        ) {
          video = stat as Record<string, unknown>;
        }
      }
      const codec =
        typeof video?.codecId === "string"
          ? byId.get(video.codecId)
          : undefined;
      const sender = pc
        .getSenders()
        .find((candidate) => candidate.track?.kind === "video");
      const encoding = sender?.getParameters().encodings[0];
      results.push({
        mimeType: typeof codec?.mimeType === "string" ? codec.mimeType : null,
        sdpFmtpLine:
          typeof codec?.sdpFmtpLine === "string" ? codec.sdpFmtpLine : null,
        encoderImplementation:
          typeof video?.encoderImplementation === "string"
            ? video.encoderImplementation
            : null,
        powerEfficientEncoder:
          typeof video?.powerEfficientEncoder === "boolean"
            ? video.powerEfficientEncoder
            : null,
        bytesSent: Number(video?.bytesSent ?? 0),
        timestamp: Number(video?.timestamp ?? 0),
        frameHeight: Number(video?.frameHeight ?? 0),
        framesPerSecond: Number(video?.framesPerSecond ?? 0),
        maxBitrate: encoding?.maxBitrate ?? null,
        scaleResolutionDownBy: encoding?.scaleResolutionDownBy ?? null,
      });
    }
    return results;
  });
}

function viewerInboundCodec(viewer: Page) {
  return viewer.evaluate(async () => {
    for (const pc of window.observedPeers) {
      if (pc.connectionState !== "connected") continue;
      const report = await pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      for (const stat of report.values()) {
        byId.set(stat.id as string, stat as Record<string, unknown>);
      }
      for (const stat of report.values()) {
        if (
          stat.type === "inbound-rtp" &&
          (stat.kind === "video" || stat.mediaType === "video")
        ) {
          const codec =
            typeof stat.codecId === "string"
              ? byId.get(stat.codecId)
              : undefined;
          return {
            mimeType:
              typeof codec?.mimeType === "string" ? codec.mimeType : null,
            sdpFmtpLine:
              typeof codec?.sdpFmtpLine === "string" ? codec.sdpFmtpLine : null,
            frameHeight: Number(stat.frameHeight ?? 0),
            framesDecoded: Number(stat.framesDecoded ?? 0),
          };
        }
      }
    }
    return null;
  });
}

function extractProfile(fmtp: string | null): string | null {
  if (!fmtp) return null;
  const match = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp);
  return match ? match[1]!.toLowerCase() : null;
}

test("P2P 多收看者（模擬 Safari 僅支援 42e01f 與標準 Chrome）：房主協商同一 H.264 profile 與編碼器且位元率一致", async ({
  newRoomPage,
}, testInfo) => {
  test.setTimeout(90_000);
  const [host, safariLike, standardChrome] = await Promise.all([
    newRoomPage(),
    newRoomPage(),
    newRoomPage(),
  ]);
  await Promise.all([
    observePeers(host),
    observePeers(safariLike),
    observePeers(standardChrome),
  ]);
  await restrictViewerToConstrainedBaseline(safariLike);
  // 本測試比較第三層 RTP 的 profile、編碼器與位元率（T-152 起要先讓第二層不可用）。
  await forceLiveTier(host);

  await host.goto("/");
  await enableEncoderStats(host);
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const invite = await code.innerText();

  // 使用 4K 片源搭配 1080P／30 FPS：未修正前兩路會因編碼器不同（OpenH264 vs VideoToolbox）拉開明顯差距。
  // T-154：等級改用「原片」，第三層 = max(1080P 保底 3 Mbps, 原片)= 3 Mbps。4K 測試片只有約 1.7 Mbps，
  // 四個百分比等級在方案 B 下會低於 1 Mbps（quality-levels.md §1），量不出兩路的公平性。
  await playMovie(host, "h264-2160p-aac");
  await host.getByRole("button", { name: /^畫質/ }).click();
  const level = host
    .getByRole("dialog", { name: "畫質" })
    .getByLabel("畫質等級");
  await level.press("End");
  await expect(level).toHaveAttribute("aria-valuetext", /^原片/);
  await host.keyboard.press("Escape");
  await startLive(host, "h264-2160p-aac");

  // 先讓模擬 Safari 收看者加入，再讓標準 Chrome 收看者加入。
  for (const [viewer, nickname] of [
    [safariLike, "模擬Safari"],
    [standardChrome, "標準Chrome"],
  ] as const) {
    await viewer.goto("/");
    const join = viewer
      .locator("form")
      .filter({ has: viewer.getByLabel("邀請碼") });
    await join.getByLabel("邀請碼").fill(invite);
    await join.getByLabel("你的暱稱").fill(nickname);
    await submitJoin(
      viewer,
      join.getByRole("button", { name: "加入", exact: true }),
    );
    await beginWatching(viewer);
  }

  await expectPlaying(safariLike, standardChrome);
  await expectPeers(host, 2, 2);

  // 等待兩條連線都以相同的 4200xx H.264 profile 與同一款編碼器穩定送出。
  await expect
    .poll(
      async () => {
        const list = await sampleHostOutboundVideos(host);
        return list.map((item) => ({
          mime: item.mimeType?.toLowerCase() ?? null,
          profile: extractProfile(item.sdpFmtpLine),
          hasEncoder: Boolean(item.encoderImplementation),
          heightOk: item.frameHeight >= 720,
          fpsOk: item.framesPerSecond >= 20,
        }));
      },
      {
        timeout: 25_000,
        message: "兩條房主連線都應以 H.264 4200xx 穩定送出影音並回報編碼器",
      },
    )
    .toEqual([
      {
        mime: "video/h264",
        profile: expect.stringMatching(/^4200[0-9a-f]{2}$/),
        hasEncoder: true,
        heightOk: true,
        fpsOk: true,
      },
      {
        mime: "video/h264",
        profile: expect.stringMatching(/^4200[0-9a-f]{2}$/),
        hasEncoder: true,
        heightOk: true,
        fpsOk: true,
      },
    ]);

  // 給頻寬估計與畫質爬坡 8 秒進入穩態，再量測 6 秒區間平均位元率。
  await host.waitForTimeout(8_000);
  const before = await sampleHostOutboundVideos(host);
  await host.waitForTimeout(6_000);
  const after = await sampleHostOutboundVideos(host);

  expect(before).toHaveLength(2);
  expect(after).toHaveLength(2);

  const [aBefore, bBefore] = before as [
    OutboundVideoSample,
    OutboundVideoSample,
  ];
  const [aAfter, bAfter] = after as [OutboundVideoSample, OutboundVideoSample];

  // 1. 兩條房主連線必須協商到完全相同的 codec、profile-level-id、編碼器實作與編碼參數。
  expect(aAfter.mimeType?.toLowerCase()).toBe("video/h264");
  expect(bAfter.mimeType?.toLowerCase()).toBe("video/h264");
  const hostProfileA = extractProfile(aAfter.sdpFmtpLine);
  const hostProfileB = extractProfile(bAfter.sdpFmtpLine);
  expect(hostProfileA).not.toBeNull();
  expect(hostProfileA).toBe(hostProfileB);
  expect(aAfter.encoderImplementation).toBeTruthy();
  expect(aAfter.encoderImplementation).toBe(bAfter.encoderImplementation);
  expect(aAfter.powerEfficientEncoder).toBe(bAfter.powerEfficientEncoder);
  expect(aAfter.sdpFmtpLine).toContain("packetization-mode=1");
  expect(bAfter.sdpFmtpLine).toContain("packetization-mode=1");
  expect(aAfter.maxBitrate).toBe(3_000_000);
  expect(bAfter.maxBitrate).toBe(3_000_000);
  expect(aAfter.scaleResolutionDownBy).toBe(2);
  expect(bAfter.scaleResolutionDownBy).toBe(2);

  // 2. 兩位收看者端都收到同一個 H.264 Constrained Baseline profile（42e0xx）且正常解碼。
  const [vSafari, vChrome] = await Promise.all([
    viewerInboundCodec(safariLike),
    viewerInboundCodec(standardChrome),
  ]);
  expect(vSafari?.mimeType?.toLowerCase()).toBe("video/h264");
  expect(vChrome?.mimeType?.toLowerCase()).toBe("video/h264");
  expect(extractProfile(vSafari?.sdpFmtpLine ?? null)).toMatch(
    /^42e0[0-9a-f]{2}$/,
  );
  expect(extractProfile(vChrome?.sdpFmtpLine ?? null)).toBe(
    extractProfile(vSafari?.sdpFmtpLine ?? null),
  );
  expect(vSafari?.frameHeight ?? 0).toBeGreaterThanOrEqual(720);
  expect(vChrome?.frameHeight ?? 0).toBeGreaterThanOrEqual(720);
  expect(vSafari?.framesDecoded ?? 0).toBeGreaterThan(30);
  expect(vChrome?.framesDecoded ?? 0).toBeGreaterThan(30);

  // 3. 穩態位元率兩路均大於 1.5 Mbps，且在合理誤差內（保留 VBR 自然波動餘裕 ≤ 2.0 倍）。
  const rateA =
    ((aAfter.bytesSent - aBefore.bytesSent) * 8) /
    (aAfter.timestamp - aBefore.timestamp);
  const rateB =
    ((bAfter.bytesSent - bBefore.bytesSent) * 8) /
    (bAfter.timestamp - bBefore.timestamp);
  expect(rateA).toBeGreaterThan(1_500);
  expect(rateB).toBeGreaterThan(1_500);
  const ratio = Math.max(rateA, rateB) / Math.min(rateA, rateB);
  expect(ratio).toBeLessThanOrEqual(2.0);

  await host.evaluate(() => {
    window.__diagMediaPermission?.getTracks().forEach((t) => t.stop());
  });

  const summary = `hostProfiles=[${hostProfileA}, ${hostProfileB}], encoders=[${aAfter.encoderImplementation}, ${bAfter.encoderImplementation}], powerEfficient=[${aAfter.powerEfficientEncoder}, ${bAfter.powerEfficientEncoder}], viewerProfiles=[${extractProfile(vSafari?.sdpFmtpLine ?? null)}, ${extractProfile(vChrome?.sdpFmtpLine ?? null)}], ratesKbps=[${Math.round(rateA)}, ${Math.round(rateB)}], ratio=${ratio.toFixed(2)}`;
  testInfo.annotations.push({ type: "bitrate-fairness", description: summary });
  console.log(summary);
});
