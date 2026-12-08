/**
 * 房主本機套用對端 answer 前的頻寬調整（streaming.md §2「頻寬估計」「第三層保底位元率下限」，T-139、T-151）。
 * 只改房主自己 `setRemoteDescription` 的字串，不送給任何人。
 *
 * 1. 音訊不參與 transport-cc：拿掉 audio m-section 的 `a=rtcp-fb:* transport-cc` 與
 *    transport-wide-cc 標頭擴充，避免影音 BUNDLE 時頻寬估計周期性下滑（ADR 0005）。
 * 2. 第三層保底下限：在 video m-section 的視訊 codec `a=fmtp` 補上 Chrome 支援的
 *    `x-google-min-bitrate` 與 `x-google-start-bitrate`（單位 kbps），避免起播或低估時掉到個位數 Mbps。
 */

const VIDEO_RTPMAP = /^a=rtpmap:(\d+)\s+([a-z0-9-]+)\/\d+/i;
const AUX_VIDEO_CODECS = new Set(["rtx", "red", "ulpfec", "flexfec-03"]);
const GOOGLE_BITRATE_PARAM = /(?:^|;)x-google-(?:min|start)-bitrate=\d+/gi;

export function withoutAudioTransportCc(sdp: string): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  return sdp
    .split(/(?=\r?\nm=)/)
    .map((section) => {
      const lead = /^\r?\n/.exec(section)?.[0] ?? "";
      const body = section.slice(lead.length);
      if (!body.startsWith("m=audio ")) return section;
      const lines = body
        .split(/\r?\n/)
        .filter(
          (line) =>
            !/^a=rtcp-fb:\S+ transport-cc\s*$/i.test(line) &&
            !/^a=extmap:\S+ \S*transport-wide-cc/i.test(line),
        );
      return lead + lines.join(eol);
    })
    .join("");
}

export interface VideoBitrateFloorOptions {
  /** 第三層保底下限（bps）；≤ 0 時不修改 SDP。 */
  minBitrateBps: number;
  /** 第三層上限（bps）；min 與 start 皆夾在此值以內。 */
  maxBitrateBps: number;
}

/**
 * 於 video m-section 的主視訊 codec（H.264／VP8 等，排除 RTX／FEC）寫入
 * `x-google-min-bitrate` 與 `x-google-start-bitrate`（kbps）。只用於房主本機 `setRemoteDescription`。
 */
export function withVideoBitrateFloor(
  sdp: string,
  { minBitrateBps, maxBitrateBps }: VideoBitrateFloorOptions,
): string {
  if (!(minBitrateBps > 0) || !(maxBitrateBps > 0)) return sdp;
  const clampedMin = Math.min(minBitrateBps, maxBitrateBps);
  const minKbps = Math.floor(clampedMin / 1000);
  if (minKbps <= 0) return sdp;
  const startKbps = Math.floor(
    Math.min(
      Math.max(Math.round(clampedMin * 1.25), clampedMin),
      maxBitrateBps,
    ) / 1000,
  );
  const suffix = `x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps}`;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  let changed = false;

  const rewritten = sdp
    .split(/(?=\r?\nm=)/)
    .map((section) => {
      const lead = /^\r?\n/.exec(section)?.[0] ?? "";
      const body = section.slice(lead.length);
      if (!body.startsWith("m=video ")) return section;
      const lines = body.split(/\r?\n/);
      const videoPts = new Set<string>();
      for (const line of lines) {
        const match = VIDEO_RTPMAP.exec(line);
        if (!match) continue;
        if (!AUX_VIDEO_CODECS.has(match[2]!.toLowerCase())) {
          videoPts.add(match[1]!);
        }
      }
      if (videoPts.size === 0) return section;

      const seenFmtp = new Set<string>();
      const out: string[] = [];
      for (const line of lines) {
        const fmtp = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
        if (fmtp && videoPts.has(fmtp[1]!)) {
          seenFmtp.add(fmtp[1]!);
          const cleaned = fmtp[2]!
            .replace(GOOGLE_BITRATE_PARAM, "")
            .replace(/^;+|;+$/g, "");
          const next = cleaned ? `${cleaned};${suffix}` : suffix;
          out.push(`a=fmtp:${fmtp[1]} ${next}`);
          changed = true;
        } else {
          out.push(line);
        }
      }

      // 沒有 a=fmtp 行的視訊 codec（例如純 VP8），緊接在對應 a=rtpmap 後補上一行。
      const finalLines: string[] = [];
      for (const line of out) {
        finalLines.push(line);
        const rtpmap = VIDEO_RTPMAP.exec(line);
        if (rtpmap && videoPts.has(rtpmap[1]!) && !seenFmtp.has(rtpmap[1]!)) {
          finalLines.push(`a=fmtp:${rtpmap[1]} ${suffix}`);
          changed = true;
        }
      }
      return lead + finalLines.join(eol);
    })
    .join("");

  return changed ? rewritten : sdp;
}

/** 房主套用遠端 answer SDP 前的全部本機頻寬調整（T-139＋T-151）。 */
export function tuneHostAnswerSdp(
  sdp: string,
  floor?: VideoBitrateFloorOptions,
): string {
  const withoutAudio = withoutAudioTransportCc(sdp);
  return floor ? withVideoBitrateFloor(withoutAudio, floor) : withoutAudio;
}
