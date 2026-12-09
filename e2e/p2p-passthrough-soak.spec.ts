import { writeFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import {
  installHostRateTrace,
  peakHostRate,
} from "./passthrough-host-rate-trace";
import { observePeers } from "./p2p-media";
import { joinAndWatch } from "./passthrough-room";
import {
  installRateTrace,
  leadSeconds,
  rateWindows,
  readRateTrace,
  type RateSample,
  type RateTrace,
} from "./passthrough-rate-trace";
import { test } from "./room-pages";

// BUG-006 長時間實測（手動）：設 PT_SOAK_FILE=本機影片路徑才會跑，素材不 commit。
// 雙水位配速（附錄 C §4 條件 1）：每 10 秒記錄每位收看者的超前量、recv10s、那幾段的局部位元率、
// 倍數、cum/b、掉幀、層級；摘要記錄起播到超前量 10 秒要多久、暖機後連續有效區間與緩衝趨勢、平均接收／原片。
// 驗收：從開播位置起片長夠、每輪都有新樣本且每個窗對應新樣本、播放／影格／接收持續前進、沒有 silent、
// 不降層、超前量不超過上限、穩態 10 秒窗 ≤ 1.0 × 局部位元率（5% 誤差）、暖機（第一次到 10 秒）後的
// 連續有效區間超前量 ≥ PT_SOAK_MIN_AHEAD 秒且沒有卡頓。報告只輸出已知原因碼與數值，不含自由字串或檔名。
// 變數：PT_SOAK_SECONDS（預設 620）、PT_SOAK_UPLOAD（上傳 Mbps）、PT_SOAK_VIEWERS（同時開播人數，
// 預設 1）、PT_SOAK_MIN_AHEAD（預設 5；已知會不足的情境設 0 只記錄）、PT_SOAK_OUT（JSON 輸出路徑）。
// 用正式建置（vite preview）時只能跑這支 spec（loopback、轉碼等案例會匯入 dev server 的 `/src/`），
// `pnpm dev:preview` 與 Playwright 會共用同一組 WEB_PORT／SIGNAL_PORT：
// - macOS／Linux（POSIX shell）：
//   pnpm --filter @project/web build
//   E2E_WEB_COMMAND="pnpm dev:preview" WEB_PORT=5293 SIGNAL_PORT=8907 \
//   PT_SOAK_FILE=/path/4k.mkv PT_SOAK_OUT=/tmp/soak.json \
//   pnpm e2e --project=chrome p2p-passthrough-soak
// - Windows（PowerShell）：
//   pnpm --filter @project/web build
//   $env:E2E_WEB_COMMAND="pnpm dev:preview"; $env:WEB_PORT="5293"; $env:SIGNAL_PORT="8907"; `
//   $env:PT_SOAK_FILE="C:\path\4k.mkv"; $env:PT_SOAK_OUT="$env:TEMP\soak.json"; `
//   pnpm e2e --project=chrome p2p-passthrough-soak

const file = process.env.PT_SOAK_FILE;
const seconds = Number(process.env.PT_SOAK_SECONDS ?? 620);
const viewerCount = Number(process.env.PT_SOAK_VIEWERS ?? 1);
const minAhead = Number(process.env.PT_SOAK_MIN_AHEAD ?? 5);
const uploadMbps = process.env.PT_SOAK_UPLOAD
  ? Number(process.env.PT_SOAK_UPLOAD)
  : null;

/** 從 `reached` 之後取連續有效前綴（同 config／epoch、無降層、無卡頓與中斷）。 */
function continuousAfter(samples: readonly RateSample[], reached: RateSample) {
  const after = samples.filter((s) => s.at > reached.at);
  const stretch: RateSample[] = [];
  for (const s of after) {
    if (
      s.tier !== "passthrough" ||
      s.config !== reached.config ||
      s.epoch !== reached.epoch ||
      s.stalls !== reached.stalls ||
      s.breaks !== reached.breaks
    )
      break;
    stretch.push(s);
  }
  return { after, stretch };
}

function summarize(trace: RateTrace) {
  const pt = trace.samples.filter((s) => s.tier === "passthrough");
  const started = trace.starts[0]?.at;
  const playing = pt.filter((s) => started !== undefined && s.at >= started);
  const reached = playing.find(
    (s) => s.ahead >= 10 && s.epoch !== "" && !s.epoch.endsWith(":pending"),
  );
  const { after, stretch } = reached
    ? continuousAfter(trace.samples, reached)
    : { after: [], stretch: [] };
  const last = pt.at(-1);
  const steady = rateWindows(trace, 10, true).filter((w) => w.steady);
  const stretchStart = stretch[0];
  const stretchEnd = stretch.at(-1);
  const stretchMinutes =
    stretchStart && stretchEnd && stretchEnd.at > stretchStart.at
      ? (stretchEnd.at - stretchStart.at) / 60_000
      : 0;
  return {
    bitrate: trace.bitrate,
    tier:
      trace.samples.at(-1)?.tier === "passthrough" ? "passthrough" : "other",
    reach10FromStartS:
      started !== undefined && reached
        ? +((reached.at - started) / 1000).toFixed(1)
        : null,
    minAheadFromStart: playing.length
      ? +Math.min(...playing.map((s) => s.ahead)).toFixed(2)
      : null,
    afterSeconds: after.length,
    stretchSeconds: stretch.length,
    minAheadAfter10: after.length
      ? +Math.min(...after.map((s) => s.ahead)).toFixed(2)
      : null,
    minAheadInStretch: stretch.length
      ? +Math.min(...stretch.map((s) => s.ahead)).toFixed(2)
      : null,
    aheadStartOfStretch: stretchStart ? +stretchStart.ahead.toFixed(2) : null,
    aheadEndOfStretch: stretchEnd ? +stretchEnd.ahead.toFixed(2) : null,
    aheadSlopePerMin:
      stretchStart && stretchEnd && stretchMinutes > 0
        ? +((stretchEnd.ahead - stretchStart.ahead) / stretchMinutes).toFixed(2)
        : null,
    stallsAfter10: reached && last ? last.stalls - reached.stalls : null,
    stalls: last?.stalls ?? 0,
    breaks: last?.breaks ?? 0,
    epochs: new Set(pt.map((s) => s.epoch)).size,
    maxAhead: +Math.max(0, ...pt.map((s) => s.ahead)).toFixed(2),
    meanRecvOverB:
      last && pt[0] && trace.bitrate && last.at > pt[0].at
        ? +(
            ((last.bytes - pt[0].bytes) * 8) /
            ((last.at - pt[0].at) / 1000) /
            trace.bitrate
          ).toFixed(4)
        : null,
    steadyWindows: steady.length,
    maxSteadyRatio10s: steady.length
      ? +Math.max(...steady.map((w) => w.ratio)).toFixed(4)
      : null,
    dropped: last?.dropped ?? 0,
    frames: last?.frames ?? 0,
    silent: trace.silent,
    demotions: trace.demotions,
    liveReasons: trace.liveReasons,
    dupReqs: trace.dupReqs,
  };
}

test("原片直送長時間雙水位配速（BUG-006 實測）", async ({ newRoomPage }) => {
  test.skip(!file, "沒有設定 PT_SOAK_FILE");
  test.setTimeout((seconds + 300) * 1000);
  const host = await newRoomPage();
  const viewers: Page[] = [];
  for (let i = 0; i < viewerCount; i++) viewers.push(await newRoomPage());
  await Promise.all([host, ...viewers].map(observePeers));
  await installHostRateTrace(host);
  for (const viewer of viewers) await installRateTrace(viewer);

  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByTestId("passthrough-switch").check();
  if (uploadMbps && Number.isFinite(uploadMbps))
    await host
      .getByTestId("passthrough-upload")
      .selectOption(String(uploadMbps));
  const analyzeStart = Date.now();
  await host.getByLabel("選擇影片").setInputFiles(file!);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 120_000,
  });
  await expect(host.getByText("正在分析片源…")).toBeHidden({
    timeout: 120_000,
  });
  const analyzeMs = Date.now() - analyzeStart;
  // 房間畫質低於原片時不送原片（BUG-012）：解析度、畫質等級、FPS 都調到「原片」。
  await host.getByRole("button", { name: /^畫質/ }).click();
  const panel = host.getByRole("dialog", { name: "畫質" });
  for (const label of ["解析度", "畫質等級", "FPS"])
    await panel.getByLabel(label).press("End");
  await expect(panel.getByLabel("畫質等級")).toHaveAttribute(
    "aria-valuetext",
    /原片/,
  );
  await host.keyboard.press("Escape");
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  const invite = await code.innerText();
  // 同時開播（加入）。
  await Promise.all(
    viewers.map((viewer, i) => joinAndWatch(viewer, invite, `朋友${i + 1}`)),
  );
  for (const viewer of viewers)
    await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
      timeout: 60_000,
    });
  // 片長要夠：從開播位置起至少還有整段實測時間（加 30 秒餘量）。
  const hostStartAt = await host
    .locator("video")
    .evaluate((v: HTMLVideoElement) => v.currentTime);
  const seen: number[] = [];
  const lastWindowT: number[] = [];
  for (const viewer of viewers) {
    const trace = await readRateTrace(viewer);
    const startAt = Math.max(hostStartAt, trace.samples.at(-1)?.time ?? 0);
    expect(trace.duration - startAt).toBeGreaterThanOrEqual(seconds + 30);
    seen.push(trace.samples.length);
    lastWindowT.push(-1);
  }
  const progress: string[] = [];

  const log: Record<string, number | string | null>[] = [];
  const started = Date.now();
  while (Date.now() - started < seconds * 1000) {
    await host.waitForTimeout(10_000);
    for (const [v, viewer] of viewers.entries()) {
      const trace = await readRateTrace(viewer);
      const pt = trace.samples.filter((s) => s.tier === "passthrough");
      const last = trace.samples.at(-1)!;
      const prevIndex = seen[v]!;
      const prev = trace.samples[prevIndex - 1];
      const high = leadSeconds(trace.bitrate);
      // 每一輪都要有新的樣本，播放、影格與（未貼上限且未到片尾時的）接收位元組都要前進。
      if (trace.samples.length - prevIndex < 8) progress.push(`${v}:samples`);
      if (prev && last.time - prev.time < 5) progress.push(`${v}:time`);
      if (prev && last.frames - last.dropped <= prev.frames - prev.dropped)
        progress.push(`${v}:frames`);
      if (
        prev &&
        last.bytes <= prev.bytes &&
        last.ahead < high - 1 &&
        last.time + last.ahead < trace.duration - 2
      )
        progress.push(`${v}:bytes`);
      seen[v] = trace.samples.length;
      const latest = rateWindows(trace, 10).at(-1);
      const fresh = latest && latest.t > lastWindowT[v]! ? latest : null;
      if (fresh) lastWindowT[v] = fresh.t;
      if (!pt[0]) continue;
      const row = {
        v,
        t: Math.round((Date.now() - started) / 1000),
        tier: last.tier === "passthrough" ? "passthrough" : "other",
        validWindow: fresh ? 1 : 0,
        ahead: +last.ahead.toFixed(2),
        recv10sMbps: fresh ? +(fresh.recvBps / 1e6).toFixed(2) : null,
        local10sMbps: fresh ? +(fresh.localBps / 1e6).toFixed(2) : null,
        ratio10s: fresh ? +fresh.ratio.toFixed(4) : null,
        cumOverB:
          last.at > pt[0].at && trace.bitrate > 0
            ? +(
                ((last.bytes - pt[0].bytes) * 8) /
                ((last.at - pt[0].at) / 1000) /
                trace.bitrate
              ).toFixed(4)
            : null,
        stalls: last.stalls,
        breaks: last.breaks,
        dropped: last.dropped,
        frames: last.frames,
        silent: trace.silent,
      };
      log.push(row);
      console.log(JSON.stringify(row));
    }
  }

  const traces = await Promise.all(viewers.map(readRateTrace));
  const summaries = traces.map(summarize);
  const peakHostMbps10s = (await peakHostRate(host)) / 1_000_000;
  const result = {
    peakHostMbps10s,
    analyzeMs,
    uploadMbps,
    viewers: viewerCount,
    minAhead,
    summaries,
    progress,
  };
  console.log(JSON.stringify(result));
  if (process.env.PT_SOAK_OUT)
    writeFileSync(
      process.env.PT_SOAK_OUT,
      JSON.stringify({ ...result, log }, null, 1),
    );

  expect(progress).toEqual([]);
  if (uploadMbps) {
    expect(peakHostMbps10s).toBeGreaterThan(0);
    // 10 秒窗保留 2% 計時餘量，包含各頻道最多 50 ms 的短期回補。
    expect(peakHostMbps10s).toBeLessThanOrEqual(uploadMbps * 0.7 * 1.02);
  }
  for (const s of summaries) {
    expect(s.silent).toBe(0);
    expect(s.demotions).toBe(0);
    expect(s.liveReasons).toEqual([]);
    expect(s.tier).toBe("passthrough");
    expect(s.dupReqs).toBe(0);
    if (minAhead > 0) expect(s.reach10FromStartS).not.toBeNull();
    // 上限生效：不超過 LEAD_S 加一段（2 秒）的整段附加誤差。
    expect(s.maxAhead).toBeLessThanOrEqual(leadSeconds(s.bitrate) + 2.5);
    // 穩態：每秒收到的媒體秒數 ≤ 1.0（5% 為整段附加與取樣邊界誤差）。
    if (seconds >= 600) expect(s.steadyWindows).toBeGreaterThan(0);
    if (s.maxSteadyRatio10s !== null)
      expect(s.maxSteadyRatio10s).toBeLessThanOrEqual(1.05);
    // 暖機後：連續有效區間涵蓋整段且超前量不低於門檻，也沒有卡頓。
    if (minAhead > 0) {
      expect(s.stretchSeconds).toBeGreaterThan(0);
      expect(s.stretchSeconds).toBe(s.afterSeconds);
      expect(s.minAheadInStretch ?? 0).toBeGreaterThanOrEqual(minAhead);
      expect(s.stallsAfter10).toBe(0);
    }
  }
});
