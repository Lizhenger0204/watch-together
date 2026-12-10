import { writeFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { observePeers } from "./p2p-media";
import { submitJoin } from "./join-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// T-151 實測（手動）：設 T151_MEASURE_FILES=影片路徑（逗號分隔，建議 1080P 與 4K 各一支）才會跑，素材不 commit。
// 1. 第二層：每支片源、四個畫質等級各轉 T151_MEASURE_SEGMENTS 段（預設 12 段，約 24 秒），記錄
//    實際影像位元率、編碼器（硬體／軟體、quantizer／variable、QP）、速度；另列 isConfigSupported 矩陣。
// 2. 第三層：開關關閉、房主沒有 VideoEncoder（第二層不可用），房間畫質「原片」解析度＋四個畫質等級，
//    每秒取房主 outbound-rtp 的實際位元率、targetBitrate、可用頻寬、qualityLimitationReason；
//    「最低」另跑一次拿掉 x-google-min-bitrate／start-bitrate 的對照組。
// 報告只輸出數值與固定代碼，不含檔名。T151_MEASURE_OUT=JSON 輸出路徑。
// VPN 開著時 Chrome 只用預設路由介面收集 candidate，本機兩分頁可能連不上；可改用給了攝影機／麥克風權限的
// 設定（Chrome 才會列出所有網卡）。
// - macOS／Linux：WEB_PORT=5673 SIGNAL_PORT=9287 T151_MEASURE_FILES=/path/1080.mp4,/path/4k.mp4 \
//   T151_MEASURE_OUT=/tmp/t151.json pnpm e2e --project=chrome p2p-quality-measure
// - Windows（PowerShell）：$env:T151_MEASURE_FILES="C:\v\1080.mp4,C:\v\4k.mp4"; `
//   $env:T151_MEASURE_OUT="$env:TEMP\t151.json"; pnpm e2e --project=chrome p2p-quality-measure

const files = (process.env.T151_MEASURE_FILES ?? "")
  .split(",")
  .map((f) => f.trim())
  .filter(Boolean);
const segments = Number(process.env.T151_MEASURE_SEGMENTS ?? 12);
const liveSeconds = Number(process.env.T151_MEASURE_LIVE_SECONDS ?? 40);
const report: Record<string, unknown> = {};

test.skip(files.length === 0, "未設定 T151_MEASURE_FILES");
test.describe.configure({ mode: "serial" });
test.afterAll(() => {
  const out = process.env.T151_MEASURE_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 2));
});

// 與 shared 的 QUALITY_LEVEL_QP、BITRATE_BY_TIER_AND_LEVEL 相同（頁面內不載入 shared）。
const QP = { low: 32, standard: 26, high: 22, ultra: 18 } as const;
const REF: Record<number, Record<keyof typeof QP, number>> = {
  1080: { low: 4e6, standard: 8e6, high: 12e6, ultra: 20e6 },
  2160: { low: 12e6, standard: 20e6, high: 32e6, ultra: 45e6 },
};

async function pickFile(page: Page, path: string) {
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.id = "t151-file";
    document.body.append(input);
  });
  await page.locator("#t151-file").setInputFiles(path);
}

test("第二層：四個畫質等級的實際位元率與編碼器", async ({ page }) => {
  test.setTimeout(30 * 60_000);
  await page.goto("/");
  const results = [];
  for (const [i, path] of files.entries()) {
    await pickFile(page, path);
    const result = await page.evaluate(
      async ({ QP, REF, segments }) => {
        const load = (p: string) => import(/* @vite-ignore */ p);
        const { openSource } = (await load(
          "/src/features/passthrough/host/source-model.ts",
        )) as typeof import("../apps/web/src/features/passthrough/host/source-model");
        const { audioSegments } = (await load(
          "/src/features/passthrough/host/segment-store.ts",
        )) as typeof import("../apps/web/src/features/passthrough/host/segment-store");
        const { TranscodeStore } = (await load(
          "/src/features/passthrough/transcode/transcode-store.ts",
        )) as typeof import("../apps/web/src/features/passthrough/transcode/transcode-store");
        const input = document.getElementById("t151-file") as HTMLInputElement;
        const file = input.files![0]!;
        input.remove();
        const opened = await openSource(file);
        if (!opened.ok) return { error: opened.reason };
        const model = opened.model;
        const entry = model.video.entry;
        const height = entry.kind === "video" ? entry.height : 0;
        const width = entry.kind === "video" ? entry.width : 0;
        const tier = height > 1440 ? 2160 : 1080;
        const support: Record<string, boolean> = {};
        for (const hw of ["prefer-hardware", "prefer-software"] as const)
          for (const mode of ["quantizer", "variable"] as const) {
            const r = await VideoEncoder.isConfigSupported({
              codec: tier > 1080 ? "avc1.640033" : "avc1.64002a",
              width,
              height,
              hardwareAcceleration: hw,
              bitrateMode: mode,
              ...(mode === "variable" ? { bitrate: 8e6 } : {}),
              latencyMode: "quality",
              avc: { format: "avc" },
            }).catch(() => ({ supported: false }));
            support[`${hw}/${mode}`] = r.supported === true;
          }
        const original = audioSegments(model);
        const rows = model.plan.rows;
        const count = Math.min(segments, rows.length);
        const levels = [];
        for (const level of ["low", "standard", "high", "ultra"] as const) {
          const store = new TranscodeStore(
            model,
            {
              height,
              level,
              qp: QP[level],
              bitrate: REF[tier]![level],
              maxVideoBitrate: 1e9,
            },
            original,
          );
          try {
            const speed = await store.trial();
            let bytes = 0;
            let media = 0;
            const started = performance.now();
            for (let s = 0; s < count; s++) {
              const seg = await store.segment(0, s);
              bytes += seg.bytes.byteLength;
              media += rows[s]![1] - rows[s]![0];
            }
            const elapsed = (performance.now() - started) / 1000;
            levels.push({
              level,
              mbps: +((bytes * 8) / media / 1e6).toFixed(2),
              speed: +speed.toFixed(2),
              runSpeed: +(media / elapsed).toFixed(2),
              ...store.diagnostics,
            });
          } catch (error) {
            levels.push({
              level,
              error: (error as { code?: string }).code ?? "error",
              ...store.diagnostics,
            });
          } finally {
            store.close();
          }
        }
        return {
          source: `${width}x${height}`,
          sourceMbps: +(model.bitrate / 1e6).toFixed(2),
          support,
          levels,
        };
      },
      { QP, REF, segments },
    );
    console.log(`[t151] tier2 #${i}`, JSON.stringify(result));
    results.push(result);
  }
  report.tier2 = results;
});

async function hostLive(
  host: Page,
  path: string,
  level: string,
  stripFloor: boolean,
) {
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  if (stripFloor)
    await host.addInitScript(() => {
      const set = RTCPeerConnection.prototype.setRemoteDescription as (
        this: RTCPeerConnection,
        desc?: RTCSessionDescriptionInit,
      ) => Promise<void>;
      RTCPeerConnection.prototype.setRemoteDescription = function (
        this: RTCPeerConnection,
        desc?: RTCSessionDescriptionInit,
      ) {
        const sdp = desc?.sdp?.replace(
          /;?x-google-(?:min|start)-bitrate=\d+/g,
          "",
        );
        return set.call(this, desc && { ...desc, sdp });
      };
    });
  await host.addInitScript(() => {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  });
  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await host.getByLabel("選擇影片").setInputFiles(path);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 120_000,
  });
  await setRoomQuality(host, { height: "原片", level, fps: "原片" });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  return code.innerText();
}

/** 每秒取房主已連上那條連線的影像 outbound-rtp 與 candidate-pair。 */
async function sampleHost(host: Page, seconds: number) {
  return host.evaluate(async (seconds) => {
    const pc = window.observedPeers.find(
      (p) => p.connectionState === "connected",
    )!;
    const out: Record<string, number | string | null>[] = [];
    let last: { bytes: number; at: number } | null = null;
    for (let i = 0; i <= seconds; i++) {
      const stats = await pc.getStats();
      let row: Record<string, number | string | null> = {};
      stats.forEach((s) => {
        if (s.type === "outbound-rtp" && s.kind === "video") {
          const now = s.timestamp as number;
          const bytes = s.bytesSent as number;
          row = {
            t: i,
            mbps: last
              ? +(((bytes - last.bytes) * 8) / (now - last.at) / 1e3).toFixed(2)
              : null,
            target: s.targetBitrate
              ? +(s.targetBitrate / 1e6).toFixed(2)
              : null,
            height: s.frameHeight ?? null,
            fps: s.framesPerSecond ?? null,
            limit: s.qualityLimitationReason ?? null,
            encoder: s.encoderImplementation ?? null,
            ...row,
          };
          last = { bytes, at: now };
        }
        if (
          s.type === "candidate-pair" &&
          s.nominated &&
          s.state === "succeeded"
        )
          row.available = s.availableOutgoingBitrate
            ? +(s.availableOutgoingBitrate / 1e6).toFixed(2)
            : null;
      });
      out.push(row);
      await new Promise((r) => setTimeout(r, 1000));
    }
    return out;
  }, seconds);
}

function summarize(samples: Record<string, number | string | null>[]) {
  const rates = samples
    .map((s) => s.mbps)
    .filter((v): v is number => typeof v === "number");
  const steady = rates.slice(10);
  const avg = (xs: number[]) =>
    xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null;
  const first = (mbps: number) => rates.findIndex((r) => r >= mbps);
  return {
    first5s: avg(rates.slice(0, 5)),
    steadyAvg: avg(steady),
    steadyMin: steady.length ? Math.min(...steady) : null,
    secondsTo3: first(3),
    secondsTo9: first(9),
    encoder: samples.at(-1)?.encoder ?? null,
    height: samples.at(-1)?.height ?? null,
    limits: [...new Set(samples.map((s) => s.limit))],
  };
}

async function joinAndConnect(host: Page, viewer: Page, invite: string) {
  await viewer.goto("/");
  const join = viewer
    .locator("form")
    .filter({ has: viewer.getByLabel("邀請碼") });
  await join.getByLabel("邀請碼").fill(invite);
  await join.getByLabel("你的暱稱").fill("朋友甲");
  await submitJoin(
    viewer,
    join.getByRole("button", { name: "加入", exact: true }),
  );
  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await expect
    .poll(
      () =>
        host.evaluate(() =>
          window.observedPeers.some((p) => p.connectionState === "connected"),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  return host.evaluate(
    () =>
      window.observedPeers
        .find((p) => p.connectionState === "connected")
        ?.remoteDescription?.sdp.match(/x-google-min-bitrate=\d+/)?.[0] ?? null,
  );
}

for (const [i, path] of files.entries()) {
  for (const [level, stripFloor] of [
    ["最低", false],
    ["最低", true],
    ["標準", false],
    ["高", false],
    ["超高畫質", false],
  ] as const)
    test(`第三層：#${i} ${level}${stripFloor ? "（拿掉下限）" : ""}`, async ({
      newRoomPage,
    }) => {
      test.setTimeout(5 * 60_000);
      const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
      await observePeers(host);
      const invite = await hostLive(host, path, level, stripFloor);
      const sdp = await joinAndConnect(host, viewer, invite);
      const samples = await sampleHost(host, liveSeconds);
      const key = `tier3#${i}/${level}${stripFloor ? "/nofloor" : ""}`;
      const summary = { floorParam: sdp, ...summarize(samples) };
      console.log(`[t151] ${key}`, JSON.stringify(summary));
      report[key] = { summary, samples };
    });

  // 下限只在協商時寫入 SDP；直播中降畫質只改 maxBitrate，確認舊下限不會把位元率撐在新上限之上。
  test(`第三層：#${i} 直播中由超高畫質降到 720P 最低`, async ({
    newRoomPage,
  }) => {
    test.setTimeout(5 * 60_000);
    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    await observePeers(host);
    const invite = await hostLive(host, path, "超高畫質", false);
    const sdp = await joinAndConnect(host, viewer, invite);
    const before = await sampleHost(host, 20);
    await setRoomQuality(host, { height: "720P", level: "最低" });
    const after = await sampleHost(host, 25);
    const key = `tier3#${i}/downgrade`;
    const summary = {
      floorParam: sdp,
      before: summarize(before),
      after: summarize(after),
    };
    console.log(`[t151] ${key}`, JSON.stringify(summary));
    report[key] = { summary, before, after };
  });
}
