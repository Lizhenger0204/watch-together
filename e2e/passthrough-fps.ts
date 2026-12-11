import type { Page } from "@playwright/test";

type Segment = {
  frames: number;
  ticks: number;
  bytes: number;
  sequence: number;
};

declare global {
  interface Window {
    videoSegments: Segment[];
  }
}

/** 讀收看端實際送進 MSE 的影像樣本數。使用最新一個影像 SourceBuffer，切層時重新計數。 */
export async function observeVideoSegments(page: Page) {
  await page.addInitScript(() => {
    window.videoSegments = [];
    const add = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mime: string) {
      const buffer = add.call(this, mime);
      if (!mime.startsWith("video/")) return buffer;
      const segments: Segment[] = [];
      window.videoSegments = segments;
      const append = buffer.appendBuffer.bind(buffer);
      buffer.appendBuffer = (data) => {
        append(data);
        const bytes = ArrayBuffer.isView(data)
          ? new DataView(data.buffer, data.byteOffset, data.byteLength)
          : new DataView(data);
        const locate = (type: number, start: number, end: number) => {
          for (let offset = start; offset + 8 <= end;) {
            const size = bytes.getUint32(offset);
            if (size < 8 || offset + size > end) break;
            if (bytes.getUint32(offset + 4) === type)
              return [offset + 8, offset + size] as const;
            offset += size;
          }
          return null;
        };
        const moof = locate(0x6d6f6f66, 0, bytes.byteLength);
        const mfhd = moof && locate(0x6d666864, ...moof);
        const traf = moof && locate(0x74726166, ...moof);
        const trun = traf && locate(0x7472756e, ...traf);
        if (!mfhd || !trun) return; // init segment
        const [start, end] = trun;
        const frames = bytes.getUint32(start + 4);
        // 此管線固定寫 data offset，並逐格寫 duration、size、flags、composition offset。
        if (start + 12 + frames * 16 !== end) return;
        let ticks = 0;
        for (let i = 0; i < frames; i++)
          ticks += bytes.getUint32(start + 12 + i * 16);
        const sequence = bytes.getUint32(mfhd[0] + 4);
        if (!segments.some((segment) => segment.sequence === sequence))
          segments.push({ frames, ticks, bytes: bytes.byteLength, sequence });
      };
      return buffer;
    };
  });
}

export function videoSegments(page: Page) {
  return page.evaluate(() => window.videoSegments);
}
