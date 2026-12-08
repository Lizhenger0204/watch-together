import { describe, expect, it } from "vitest";
import {
  tuneHostAnswerSdp,
  withoutAudioTransportCc,
  withVideoBitrateFloor,
} from "./answer-tuning";
import { TWCC_ANSWER } from "./answer-tuning.fixtures";

describe("withoutAudioTransportCc", () => {
  it("只拿掉 audio 段的 transport-cc 回饋與標頭擴充，video 段與其他行不動", () => {
    const out = withoutAudioTransportCc(TWCC_ANSWER);
    const [video, audio] = out.split("\r\nm=audio");
    expect(video).toContain("a=rtcp-fb:102 transport-cc");
    expect(video).toContain("transport-wide-cc-extensions-01");
    expect(audio).not.toContain("transport-cc");
    expect(audio).not.toContain("transport-wide-cc");
    expect(audio).toContain(
      "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
    );
    expect(audio).toContain("a=fmtp:111 minptime=10;useinbandfec=1");
    expect(out.endsWith("\r\n")).toBe(true);
  });

  it("沒有 audio 段或已拿掉時原樣回傳", () => {
    const once = withoutAudioTransportCc(TWCC_ANSWER);
    expect(withoutAudioTransportCc(once)).toBe(once);
    const videoOnly = TWCC_ANSWER.split("\r\nm=audio")[0]! + "\r\n";
    expect(withoutAudioTransportCc(videoOnly)).toBe(videoOnly);
  });
});

describe("withVideoBitrateFloor（T-151）", () => {
  it("於 video codec fmtp 補上 x-google-min-bitrate 與 x-google-start-bitrate，不改 audio 與 RTX", () => {
    const sdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 102 103 96",
      "a=rtpmap:102 H264/90000",
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
      "a=rtpmap:103 rtx/90000",
      "a=fmtp:103 apt=102",
      "a=rtpmap:96 VP8/90000",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10",
      "",
    ].join("\r\n");
    const out = withVideoBitrateFloor(sdp, {
      minBitrateBps: 3_000_000,
      maxBitrateBps: 8_000_000,
    });
    expect(out).toContain(
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f;x-google-min-bitrate=3000;x-google-start-bitrate=3750",
    );
    expect(out).toContain("a=fmtp:103 apt=102\r\n");
    expect(out).toContain(
      "a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-min-bitrate=3000;x-google-start-bitrate=3750",
    );
    expect(out).toContain("a=fmtp:111 minptime=10\r\n");
  });

  it("minBitrate 高於 maxBitrate（例如經 TURN 壓到 8 Mbps）時夾在 maxBitrate 以內", () => {
    const sdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 102",
      "a=rtpmap:102 H264/90000",
      "a=fmtp:102 packetization-mode=1",
      "",
    ].join("\r\n");
    const out = withVideoBitrateFloor(sdp, {
      minBitrateBps: 9_000_000,
      maxBitrateBps: 8_000_000,
    });
    expect(out).toContain(
      "a=fmtp:102 packetization-mode=1;x-google-min-bitrate=8000;x-google-start-bitrate=8000",
    );
  });

  it("tuneHostAnswerSdp 同時移除 audio transport-cc 與寫入 video 下限", () => {
    const out = tuneHostAnswerSdp(TWCC_ANSWER, {
      minBitrateBps: 6_000_000,
      maxBitrateBps: 12_000_000,
    });
    const [video, audio] = out.split("\r\nm=audio");
    expect(video).toContain("x-google-min-bitrate=6000");
    expect(video).toContain("x-google-start-bitrate=7500");
    expect(audio).not.toContain("transport-cc");
  });
});
