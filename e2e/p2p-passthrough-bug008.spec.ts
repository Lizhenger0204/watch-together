import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { openSource } from "../apps/web/src/features/passthrough/host/source-model";
import { submitJoin } from "./join-room";
import { observePeers } from "./p2p-media";
import { enablePtDebug, expectSynced } from "./passthrough-room";
import { setRoomQuality } from "./passthrough-traffic";
import { test } from "./room-pages";

// BUG-008 回歸 E2E（真 Chrome）：
// 1. 真實流程順序：收看者先在房間等開播、房主先選片再開開關、停播切換再開播、房主重整後自動恢復。
// 2. 帶 Matroska Xiph Audio Lacing 的 MKV（模擬 mkvmerge 預設輸出）正常走原片直送，不再報 mkv-timescale／no-source；
//    遇到不支援片源時，房主開關區與成員列表皆顯示具體原因與原因碼。

const fixture = (rel: string) =>
  fileURLToPath(new URL(`./fixtures/${rel}`, import.meta.url));

const h264Mp4 = fixture("h264-gop2-30s-aac.mp4");
const hevcOpenGopMkv = fixture("passthrough/hevc-open-gop-8s.mkv");
const audioShort2sMp4 = fixture("passthrough/hevc-audio-short-2s.mp4");

function ebmlVint(len: number): Uint8Array {
  if (len < 0x7f) return new Uint8Array([0x80 | len]);
  if (len < 0x3fff) return new Uint8Array([0x40 | (len >> 8), len & 0xff]);
  return new Uint8Array([0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function el(id: number[], payload: Uint8Array): Uint8Array {
  return concat(new Uint8Array(id), ebmlVint(payload.length), payload);
}

/** 將既有的 MKV 音軌改寫成 8 幀一組的 Xiph Lacing SimpleBlock（模擬 mkvmerge 預設輸出）。 */
async function buildXiphLacedMkv(sourcePath: string): Promise<Uint8Array> {
  const raw = new Uint8Array(readFileSync(sourcePath));
  const parsed = await openSource(new Blob([raw]));
  if (!parsed.ok || !parsed.model.audio)
    throw new Error("fixture must be valid MKV with audio");
  const vSamples = parsed.model.video.samples;
  const aSamples = parsed.model.audio.samples;
  const vPayloads = await parsed.model.video.readSlice(0, vSamples.length);
  const aPayloads = await parsed.model.audio.readSlice(0, aSamples.length);

  let clusterPos = -1;
  for (let i = 0; i < raw.length - 4; i++) {
    if (
      raw[i] === 0x1f &&
      raw[i + 1] === 0x43 &&
      raw[i + 2] === 0xb6 &&
      raw[i + 3] === 0x75
    ) {
      clusterPos = i;
      break;
    }
  }
  if (clusterPos < 0) throw new Error("missing MKV cluster");

  const children: Uint8Array[] = [el([0xe7], new Uint8Array([0]))];
  for (let i = 0; i < vSamples.length; i++) {
    const t = vSamples[i]!.pts;
    const hdr = new Uint8Array([
      0x81,
      (t >> 8) & 0xff,
      t & 0xff,
      vSamples[i]!.key ? 0x80 : 0x00,
    ]);
    children.push(el([0xa3], concat(hdr, vPayloads[i]!)));
  }
  for (let i = 0; i < aPayloads.length; i += 8) {
    const frames = aPayloads.slice(i, i + 8);
    const t = aSamples[i]!.pts;
    if (frames.length === 1) {
      const hdr = new Uint8Array([0x82, (t >> 8) & 0xff, t & 0xff, 0x80]);
      children.push(el([0xa3], concat(hdr, frames[0]!)));
      continue;
    }
    const sizes: number[] = [];
    for (let k = 0; k < frames.length - 1; k++) {
      let s = frames[k]!.length;
      while (s >= 255) {
        sizes.push(255);
        s -= 255;
      }
      sizes.push(s);
    }
    const hdr = new Uint8Array([
      0x82,
      (t >> 8) & 0xff,
      t & 0xff,
      0x82, // keyframe | Xiph lacing
      frames.length - 1,
    ]);
    children.push(el([0xa3], concat(hdr, new Uint8Array(sizes), ...frames)));
  }

  const cluster = el([0x1f, 0x43, 0xb6, 0x75], concat(...children));
  const out = concat(raw.subarray(0, clusterPos), cluster);
  for (let i = 0; i < clusterPos - 12; i++) {
    if (
      out[i] === 0x18 &&
      out[i + 1] === 0x53 &&
      out[i + 2] === 0x80 &&
      out[i + 3] === 0x67
    ) {
      const fb = out[i + 4]!;
      let vl = 1;
      while (vl <= 8 && !(fb & (0x80 >> (vl - 1)))) vl++;
      const segSize = out.length - (i + 4 + vl);
      for (let k = vl - 1; k >= 0; k--) {
        out[i + 4 + k] = (segSize / Math.pow(256, vl - 1 - k)) & 0xff;
      }
      out[i + 4] = out[i + 4]! | (0x80 >> (vl - 1));
      break;
    }
  }
  return out;
}

async function joinRoomBeforeLive(
  viewer: Page,
  invite: string,
  nickname: string,
) {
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
}

test("真實流程順序：收看者先在房等開播、先選片再開開關、停播切換再開播與重整恢復", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
  await Promise.all([host, viewer].map(observePeers));
  await enablePtDebug({ host, viewer });

  await host.goto("/");
  await host.getByLabel("你的暱稱").first().fill("房主");
  await host.getByRole("button", { name: "建立房間", exact: true }).click();
  const code = host.getByTestId("invite-code");
  await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const invite = await code.innerText();

  // 1. 收看者先進入房間等待開播。
  await joinRoomBeforeLive(viewer, invite, "朋友甲");

  // 2. 房主先選片，再打開原片直送開關，並直接開播。
  await host.getByLabel("選擇影片").setInputFiles(h264Mp4);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await host.getByTestId("passthrough-switch").check();
  // 只有畫質等級「原片」才送原片（使用者 2026-12-09 決定）。
  await setRoomQuality(host, { level: "原片" });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();

  await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expectSynced(host, viewer, 15_000);

  // 3. 停播 → 關開關開播 → 停播 → 開開關開播，確認不會殘留 no-source。
  await host.getByRole("button", { name: "停止直播", exact: true }).click();
  await expect(host.getByTestId("passthrough-switch")).toBeEnabled({
    timeout: 10_000,
  });
  await host.getByTestId("passthrough-switch").uncheck();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  await expect(
    host.getByRole("button", { name: "停止直播", exact: true }),
  ).toBeVisible({ timeout: 10_000 });
  await host.getByRole("button", { name: "停止直播", exact: true }).click();
  await expect(host.getByTestId("passthrough-switch")).toBeEnabled({
    timeout: 10_000,
  });
  await host.getByTestId("passthrough-switch").check();
  await host.getByRole("button", { name: "開始直播", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });

  // 4. 房主重整分頁（保留 liveIntent 與 passthrough），重新選片後自動恢復原片直送。
  await host.reload();
  await expect(host.getByTestId("passthrough-switch")).toBeChecked({
    timeout: 10_000,
  });
  await host.getByLabel("選擇影片").setInputFiles(h264Mp4);
  await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
    timeout: 20_000,
  });
  await host.locator("video").evaluate((v: HTMLVideoElement) => {
    v.loop = true;
  });
  await host.getByRole("button", { name: "播放", exact: true }).click();
  await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
    timeout: 20_000,
  });
  await expectSynced(host, viewer, 15_000);
});

test("帶音訊 Lacing 的 MKV 正常原片直送；不支援片源時房主開關區與成員列表皆顯示具體原因與代碼", async ({
  newRoomPage,
}) => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "bug008-laced-"));
  const lacedMkvPath = join(dir, "hevc-laced-audio.mkv");
  try {
    writeFileSync(lacedMkvPath, await buildXiphLacedMkv(hevcOpenGopMkv));

    const [host, viewer] = await Promise.all([newRoomPage(), newRoomPage()]);
    await Promise.all([host, viewer].map(observePeers));
    await enablePtDebug({ host, viewer });

    await host.goto("/");
    await host.getByLabel("你的暱稱").first().fill("房主");
    await host.getByRole("button", { name: "建立房間", exact: true }).click();
    const code = host.getByTestId("invite-code");
    await expect(code).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const invite = await code.innerText();

    await host.getByTestId("passthrough-switch").check();
    await host.getByLabel("選擇影片").setInputFiles(lacedMkvPath);
    await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
      timeout: 20_000,
    });
    await expect(host.getByText("正在分析片源…")).toBeHidden({
      timeout: 15_000,
    });
    await expect(host.getByTestId("passthrough-source-issue")).toBeHidden();
    await setRoomQuality(host, { level: "原片" });
    await host.locator("video").evaluate((v: HTMLVideoElement) => {
      v.loop = true;
    });
    await host.getByRole("button", { name: "播放", exact: true }).click();
    await host.getByRole("button", { name: "開始直播", exact: true }).click();

    await joinRoomBeforeLive(viewer, invite, "朋友甲");
    await viewer.getByRole("button", { name: /點擊開始觀看/ }).click();
    await expect(viewer.getByTestId("viewer-tier")).toHaveText("原片直送", {
      timeout: 20_000,
    });
    await expectSynced(host, viewer, 15_000);

    // 換成不支援的片源（音訊短 2 秒）→ 房主開關區與成員列表都顯示具體原因與原因碼。
    await host.getByLabel("選擇影片").setInputFiles(audioShort2sMp4);
    await expect(host.getByText("檢查通過，可以播放。")).toBeVisible({
      timeout: 20_000,
    });
    await expect(host.getByTestId("passthrough-source-issue")).toContainText(
      "影音長度或起點差距超過 1 秒",
      { timeout: 15_000 },
    );
    await expect(host.getByTestId("passthrough-source-issue")).toContainText(
      "interval-end-mismatch",
    );
    await expect(
      host.getByText(
        /即時轉播（影音長度或起點差距超過 1 秒・interval-end-mismatch）/,
      ),
    ).toBeVisible({ timeout: 15_000 });
    await expect(viewer.getByTestId("viewer-tier")).toHaveText(
      "即時轉播（片源不支援原片直送）",
      { timeout: 15_000 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
