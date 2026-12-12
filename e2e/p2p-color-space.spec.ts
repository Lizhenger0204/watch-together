import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { expect, type Page } from "@playwright/test";
import { joinViewer, requireNativeHevc } from "./hevc-main10-helpers";
import { expectPlaying, forceLiveTier, observePeers } from "./p2p-media";
import { hostRoom, joinAndWatch, withoutLevelBudget } from "./passthrough-room";
import { test } from "./room-pages";

// BUG-014：量化驗證第二層轉碼（WebCodecs＋fMP4＋MSE）與第三層即時轉播（WebRTC）
// 在真 Chrome Compositor 與 Canvas 取樣下的色彩一致性。

const colorFixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/color/${name}.mp4`, import.meta.url));

const PATCHES = [
  { name: "black", rx: 160 / 1280, ry: 160 / 720 },
  { name: "dark", rx: 480 / 1280, ry: 160 / 720 },
  { name: "mid", rx: 800 / 1280, ry: 160 / 720 },
  { name: "light", rx: 1120 / 1280, ry: 160 / 720 },
  { name: "white", rx: 160 / 1280, ry: 480 / 720 },
  { name: "red", rx: 480 / 1280, ry: 480 / 720 },
  { name: "green", rx: 800 / 1280, ry: 480 / 720 },
  { name: "blue", rx: 1120 / 1280, ry: 480 / 720 },
] as const;

type Rgb = [number, number, number];
type PatchSample = Record<(typeof PATCHES)[number]["name"], Rgb>;

/** 最小 PNG 解碼器：讀取 Playwright 截圖（真實 Chrome Compositor 輸出）的 RGB 像素。 */
function decodePng(buf: Buffer) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[srcOff + x]!;
      const a = x >= bpp ? out[dstOff + x - bpp]! : 0;
      const b = y > 0 ? out[dstOff - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? out[dstOff - stride + x - bpp]! : 0;
      let v = byte;
      if (filter === 1) v = (byte + a) & 0xff;
      else if (filter === 2) v = (byte + b) & 0xff;
      else if (filter === 3) v = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (byte + paeth(a, b, c)) & 0xff;
      out[dstOff + x] = v;
    }
  }
  return {
    width,
    height,
    pixel(x: number, y: number): Rgb {
      const o = y * stride + x * bpp;
      return [out[o]!, out[o + 1]!, out[o + 2]!];
    },
  };
}

function sampleRect(
  img: ReturnType<typeof decodePng>,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
): PatchSample {
  const result = {} as PatchSample;
  for (const p of PATCHES) {
    const cx = Math.round(rx + p.rx * rw);
    const cy = Math.round(ry + p.ry * rh);
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const [pr, pg, pb] = img.pixel(cx + dx, cy + dy);
        r += pr;
        g += pg;
        b += pb;
        n++;
      }
    }
    result[p.name] = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  }
  return result;
}

function maxChannelDelta(a: PatchSample, b: PatchSample) {
  let maxDelta = 0;
  let worst = "";
  for (const p of PATCHES) {
    const pa = a[p.name];
    const pb = b[p.name];
    for (let i = 0; i < 3; i++) {
      const d = Math.abs(pb[i]! - pa[i]!);
      if (d > maxDelta) {
        maxDelta = d;
        worst = `${p.name} host=${pa.join(",")} viewer=${pb.join(",")}`;
      }
    }
  }
  return { maxDelta, worst };
}

interface TranscodeColorCase {
  file: string;
  targetHeight: number;
  expectedPrimaries: number;
  expectedMatrix: number;
}

async function verifyLayer2TranscodeColor(
  page: Page,
  cases: TranscodeColorCase[],
) {
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.goto("/");

  for (const item of cases) {
    const data = [...readFileSync(colorFixture(item.file))];
    const meta = await page.evaluate(
      async ({ bytes, targetHeight, patches }) => {
        const load = (path: string) => import(/* @vite-ignore */ path);
        const { openSource } = (await load(
          "/src/features/passthrough/host/source-model.ts",
        )) as typeof import("../apps/web/src/features/passthrough/host/source-model");
        const { audioSegments } = (await load(
          "/src/features/passthrough/host/segment-store.ts",
        )) as typeof import("../apps/web/src/features/passthrough/host/segment-store");
        const { TranscodeStore } = (await load(
          "/src/features/passthrough/transcode/transcode-store.ts",
        )) as typeof import("../apps/web/src/features/passthrough/transcode/transcode-store");
        const { parseMoov } = (await load(
          "/src/features/passthrough/timeline/mp4-reader.ts",
        )) as typeof import("../apps/web/src/features/passthrough/timeline/mp4-reader");

        document.body.innerHTML = "";
        document.body.style.margin = "0";
        document.body.style.background = "#000";
        const row = document.createElement("div");
        row.style.display = "grid";
        row.style.gridTemplateColumns = "640px 640px";
        row.style.gridTemplateRows = "360px";
        document.body.append(row);

        const mkVideo = () => {
          const v = document.createElement("video");
          v.muted = true;
          v.loop = true;
          v.style.width = "640px";
          v.style.height = "360px";
          v.style.display = "block";
          row.append(v);
          return v;
        };
        const hostVideo = mkVideo();
        const mseVideo = mkVideo();

        const blob = new Blob([new Uint8Array(bytes)], { type: "video/mp4" });
        hostVideo.src = URL.createObjectURL(blob);
        await new Promise<void>((resolve, reject) => {
          hostVideo.onloadeddata = () => resolve();
          hostVideo.onerror = () => reject(new Error("host video error"));
        });
        await hostVideo.play();

        const opened = await openSource(blob);
        if (!opened.ok) throw new Error(opened.reason);
        const model = opened.model;
        const store = new TranscodeStore(
          model,
          {
            height: targetHeight,
            level: "ultra",
            qp: 18,
            bitrate: 12_000_000,
            maxVideoBitrate: 25_000_000,
          },
          audioSegments(model),
        );
        const init = await store.init(0);
        const seg0 = await store.segment(0, 0);

        const ftypSize = new DataView(
          init.bytes.buffer,
          init.bytes.byteOffset,
        ).getUint32(0);
        const initTracks = parseMoov(init.bytes.subarray(ftypSize));
        const initColor = initTracks[0]?.entry.color ?? null;

        const ms = new MediaSource();
        mseVideo.src = URL.createObjectURL(ms);
        await new Promise((resolve) =>
          ms.addEventListener("sourceopen", resolve, { once: true }),
        );
        const vb = ms.addSourceBuffer(store.mime!);
        const append = (chunk: Uint8Array<ArrayBuffer>) =>
          new Promise<void>((resolve, reject) => {
            vb.addEventListener("updateend", () => resolve(), { once: true });
            vb.addEventListener("error", () => reject(new Error("append")), {
              once: true,
            });
            vb.appendBuffer(chunk);
          });
        vb.timestampOffset = -model.timeline.offset;
        await append(init.bytes);
        await append(seg0.bytes);
        await mseVideo.play();
        await new Promise((resolve) => setTimeout(resolve, 300));

        const sampleCanvas = (video: HTMLVideoElement) => {
          const c = document.createElement("canvas");
          c.width = video.videoWidth;
          c.height = video.videoHeight;
          const ctx = c.getContext("2d")!;
          ctx.drawImage(video, 0, 0, c.width, c.height);
          const out = {} as Record<string, [number, number, number]>;
          for (const p of patches) {
            const px = Math.round(p.rx * c.width);
            const py = Math.round(p.ry * c.height);
            const pixels = ctx.getImageData(px - 4, py - 4, 9, 9).data;
            let r = 0;
            let g = 0;
            let b = 0;
            const count = 81;
            for (let i = 0; i < pixels.length; i += 4) {
              r += pixels[i]!;
              g += pixels[i + 1]!;
              b += pixels[i + 2]!;
            }
            out[p.name] = [
              Math.round(r / count),
              Math.round(g / count),
              Math.round(b / count),
            ];
          }
          return out;
        };

        const hostCanvas = sampleCanvas(hostVideo);
        const mseCanvas = sampleCanvas(mseVideo);
        const outHeight = mseVideo.videoHeight;
        store.close();
        return { initColor, hostCanvas, mseCanvas, outHeight };
      },
      { bytes: data, targetHeight: item.targetHeight, patches: PATCHES },
    );

    expect(meta.outHeight, `${item.file} 輸出高度`).toBe(item.targetHeight);
    expect(
      meta.initColor,
      `${item.file} initSegment 應附帶 colr`,
    ).not.toBeNull();
    expect(meta.initColor?.primaries, `${item.file} primaries`).toBe(
      item.expectedPrimaries,
    );
    expect(meta.initColor?.matrix, `${item.file} matrix`).toBe(
      item.expectedMatrix,
    );
    // 不可被 2D Canvas 覆寫成 sRGB（transfer=13）
    expect(
      meta.initColor?.transfer,
      `${item.file} transfer 不可為 sRGB(13)`,
    ).not.toBe(13);

    const canvasDiff = maxChannelDelta(
      meta.hostCanvas as PatchSample,
      meta.mseCanvas as PatchSample,
    );
    expect(
      canvasDiff.maxDelta,
      `${item.file} Canvas 取樣誤差過大 (${canvasDiff.worst})`,
    ).toBeLessThanOrEqual(4);

    const img = decodePng(await page.screenshot());
    const sx = img.width / 1280;
    const sy = img.height / 360;
    const hostScreen = sampleRect(img, 0, 0, 640 * sx, 360 * sy);
    const mseScreen = sampleRect(img, 640 * sx, 0, 640 * sx, 360 * sy);
    const screenDiff = maxChannelDelta(hostScreen, mseScreen);
    expect(
      screenDiff.maxDelta,
      `${item.file} Compositor 渲染誤差過大 (${screenDiff.worst})`,
    ).toBeLessThanOrEqual(4);
  }
}

async function sampleVideoElement(page: Page) {
  const buf = await page.locator("video").screenshot();
  const img = decodePng(buf);
  return sampleRect(img, 0, 0, img.width, img.height);
}

test("第二層轉碼色彩保真（H.264：BT.709 limited／full、BT.601 limited，含縮放）", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await verifyLayer2TranscodeColor(page, [
    {
      file: "h264-bt709-limited",
      targetHeight: 720,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "h264-bt709-limited",
      targetHeight: 480,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "h264-bt709-full",
      targetHeight: 720,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "h264-bt601-limited",
      targetHeight: 720,
      expectedPrimaries: 6,
      expectedMatrix: 6,
    },
  ]);
});

test("第二層轉碼色彩保真（HEVC hev1：BT.709 limited／full、BT.601、BT.2020）", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await page.goto("/");
  await requireNativeHevc(page, "color/hevc-bt709-limited.mp4", testInfo);
  await verifyLayer2TranscodeColor(page, [
    {
      file: "hevc-bt709-limited",
      targetHeight: 720,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "hevc-bt709-limited",
      targetHeight: 480,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "hevc-bt709-full",
      targetHeight: 720,
      expectedPrimaries: 1,
      expectedMatrix: 1,
    },
    {
      file: "hevc-bt601-limited",
      targetHeight: 720,
      expectedPrimaries: 6,
      expectedMatrix: 6,
    },
    {
      file: "hevc-bt2020-limited",
      targetHeight: 720,
      expectedPrimaries: 9,
      expectedMatrix: 9,
    },
  ]);
});

test("P2P 房間端到端：BT.709 片源在第二層轉碼與第三層即時轉播均與房主色彩一致", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const path = colorFixture("h264-bt709-limited");

  // 1. 第二層轉碼
  await test.step("第二層轉碼（MSE）收看端色彩與房主一致", async () => {
    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    await Promise.all([host, viewer].map(observePeers));
    // 驗色彩、不驗 T-154 位元率上限：測試片幾乎是純色，80% 預算會把 QP 拉到 50 以上、暗部失真。
    await withoutLevelBudget(host);
    const invite = await hostRoom(host, {
      localPath: path,
      quality: { height: "720P", level: "超高畫質", fps: "30 FPS" },
    });
    await joinAndWatch(viewer, invite, "色彩測試甲");
    await expect(viewer.getByTestId("viewer-tier")).toHaveText("轉碼", {
      timeout: 20_000,
    });
    await expectPlaying(viewer);
    await new Promise((r) => setTimeout(r, 300));
    const [hostColors, viewerColors] = await Promise.all([
      sampleVideoElement(host),
      sampleVideoElement(viewer),
    ]);
    const diff = maxChannelDelta(hostColors, viewerColors);
    expect(
      diff.maxDelta,
      `第二層 P2P 色彩誤差過大 (${diff.worst})`,
    ).toBeLessThanOrEqual(5);
  });

  // 2. 第三層即時轉播（WebRTC，BT.709 H.264）
  await test.step("第三層即時轉播（WebRTC）BT.709 收看端色彩與房主一致", async () => {
    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    await Promise.all([host, viewer].map(observePeers));
    await forceLiveTier(host);
    const invite = await hostRoom(host, {
      localPath: path,
      quality: { height: "720P", level: "超高畫質", fps: "30 FPS" },
    });
    await joinViewer(viewer, invite);
    await expectPlaying(viewer);
    await new Promise((r) => setTimeout(r, 800));
    const [hostColors, viewerColors] = await Promise.all([
      sampleVideoElement(host),
      sampleVideoElement(viewer),
    ]);
    const diff = maxChannelDelta(hostColors, viewerColors);
    expect(
      diff.maxDelta,
      `第三層 WebRTC 色彩誤差過大 (${diff.worst})`,
    ).toBeLessThanOrEqual(8);
  });
});
