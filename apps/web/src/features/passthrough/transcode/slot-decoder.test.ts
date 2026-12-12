import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceModel } from "../host/source-model";
import { DecoderSlotError } from "./codec-setup";
import { stubVideoFrames } from "./slot-encoder.fixtures";
import { decodeSlots, SlotDecoder } from "./slot-decoder";

// BUG-013 第四次：3080 上《FX 戰士》OP 第 22 段只餵到下一段（單一大樣本）結尾時，
// 解碼器依重排序延遲留著當段最後一格，要再餵到下一個入口（IDR）才吐出。

const GOP = 22;
const GOPS = 3;

/** 解碼順序的 PTS（以格為單位）：IDR、四格一組的 B 金字塔（P、B、b、b），GOP 尾端單獨一個 P。 */
function gopOrder(base: number) {
  const order = [base];
  for (let p = 4; p < GOP; p += 4)
    order.push(base + p, base + p - 2, base + p - 3, base + p - 1);
  order.push(base + GOP - 1);
  return order;
}

function syntheticModel() {
  const pts = Array.from({ length: GOPS }, (_, g) => gopOrder(g * GOP)).flat();
  const samples = pts.map((p) => ({
    pts: p,
    duration: 1,
    key: p % GOP === 0,
    size: 1,
  }));
  // 每個 GOP 切成三段，第三段只有 GOP 最後一格（像 4 MiB 上限切出來的單一大樣本）。
  const video: { first: number; count: number; bytes: number }[] = [];
  const rows: [number, number, number][] = [];
  for (let g = 0; g < GOPS; g++) {
    const d = g * GOP;
    for (const [first, count] of [
      [d, 9],
      [d + 9, 12],
      [d + 21, 1],
    ] as const) {
      video.push({ first, count, bytes: count });
      const bound = Math.min(...pts.slice(first));
      rows.push([bound / 24, 0, first === d ? 1 : 0]);
    }
  }
  rows.forEach((row, i) => (row[1] = rows[i + 1]?.[0] ?? (GOP * GOPS) / 24));
  return {
    plan: { rows, video, audio: null },
    video: {
      samples,
      timescale: 24,
      entries: Array.from({ length: GOPS }, (_, g) => g * GOP),
      readSlice: async (first: number, count: number) =>
        Array.from({ length: count }, (_, i) => Uint8Array.of(first + i)),
    },
  } as unknown as SourceModel;
}

/**
 * 依 DPB bumping 輸出的假解碼器：等待輸出的影格多於 `reorder` 才吐出 PTS 最小的；
 * `bumpOnKey` 時關鍵影格（IDR）先吐出全部；flush 吐出全部。flush 後下一個樣本必須是關鍵影格。
 */
type DecoderLog = {
  flushes: number;
  keyAfterFlush: boolean[];
  errors: unknown[];
};

function reorderDecoder(
  reorder: number,
  bumpOnKey: boolean,
  log: DecoderLog,
  flushHangs = false,
) {
  return class {
    state = "unconfigured";
    decodeQueueSize = 0;
    private dpb: { timestamp: number; duration: number }[] = [];
    private needKey = false;
    constructor(
      private readonly init: {
        output: (frame: unknown) => void;
        error: (e: unknown) => void;
      },
    ) {}
    configure() {
      this.state = "configured";
    }
    decode(chunk: { type: string; timestamp: number; duration: number }) {
      if (this.needKey) {
        log.keyAfterFlush.push(chunk.type === "key");
        this.needKey = false;
        if (chunk.type !== "key") {
          const error = new DOMException("key frame required", "DataError");
          log.errors.push(error);
          queueMicrotask(() => this.init.error(error));
          return;
        }
      }
      if (bumpOnKey && chunk.type === "key") this.bump(0);
      this.dpb.push(chunk);
      this.bump(reorder);
    }
    private bump(keep: number) {
      this.dpb.sort((a, b) => a.timestamp - b.timestamp);
      for (const frame of this.dpb.splice(
        0,
        Math.max(0, this.dpb.length - keep),
      ))
        queueMicrotask(() => this.init.output({ ...frame, close() {} }));
    }
    async flush() {
      log.flushes++;
      this.bump(0);
      this.needKey = true;
      // 影格都吐出了，但排空的 promise 沒有結束（審查第 1 輪的情境）。
      await (flushHangs ? new Promise(() => {}) : Promise.resolve());
    }
    close() {
      this.state = "closed";
    }
  } as unknown as typeof VideoDecoder;
}

async function decodeAll(
  reorder: number,
  bumpOnKey: boolean,
  flushHangs = false,
) {
  const model = syntheticModel();
  const slots = decodeSlots(model);
  const log: DecoderLog = { flushes: 0, keyAfterFlush: [], errors: [] };
  let clock = 0;
  const decoder = new SlotDecoder(
    model,
    slots,
    0,
    reorderDecoder(reorder, bumpOnKey, log, flushHangs),
    { codec: "hev1" },
    () => (clock += 10),
  );
  const got: number[][] = [];
  let error: unknown = null;
  try {
    for (let i = 0; i < slots.length; i++) {
      const frames: number[] = [];
      await decoder.decode(
        i,
        (frame) => void frames.push(Math.round((frame.timestamp * 24) / 1e6)),
        () => {},
        () => undefined,
      );
      got.push(frames);
    }
  } catch (e) {
    error = e;
  } finally {
    decoder.close();
  }
  return { slots, got, log, error };
}

describe("SlotDecoder 解碼前瞻（BUG-013 第四次）", () => {
  beforeEach(() => stubVideoFrames());
  afterEach(() => vi.unstubAllGlobals());

  it("下一段只有一個樣本時，多餵到入口讓解碼器吐出當段最後一格", async () => {
    const { slots, got, log } = await decodeAll(2, true);
    expect(slots[1]).toMatchObject({ count: 12 });
    expect(slots[2]).toMatchObject({ count: 1 });
    // 每段收齊，沒有片中排空。
    got.forEach((frames, i) => expect(frames).toHaveLength(slots[i]!.count));
    expect(got.flat()).toEqual(Array.from({ length: GOP * GOPS }, (_, i) => i));
    expect(log.flushes).toBe(1);
  });

  it("解碼器只在排空時輸出：前瞻用完後片中排空，從入口接續，每段完整", async () => {
    const { slots, got, log } = await decodeAll(Infinity, false);
    got.forEach((frames, i) => expect(frames).toHaveLength(slots[i]!.count));
    expect(got.flat()).toEqual(Array.from({ length: GOP * GOPS }, (_, i) => i));
    expect(log.flushes).toBeGreaterThan(1);
    expect(log.keyAfterFlush.length).toBeGreaterThan(0);
    expect(log.keyAfterFlush.every(Boolean)).toBe(true);
    expect(log.errors).toEqual([]);
  });

  it("片中排空已吐出當段影格但沒有結束時，按逾時重試，不再對解碼器送 delta", async () => {
    const { got, log, error } = await decodeAll(Infinity, false, true);
    expect(got).toEqual([]);
    expect(error).toBeInstanceOf(DecoderSlotError);
    expect((error as DecoderSlotError).slot).toMatchObject({
      index: 0,
      completion: "timeout",
    });
    expect(log.flushes).toBe(1);
    expect(log.keyAfterFlush).toEqual([]);
    expect(log.errors).toEqual([]);
  });

  it("前瞻用完、解碼佇列不空又沒有新輸出時，2 秒後仍判逾時", async () => {
    const model = syntheticModel();
    const slots = decodeSlots(model);
    const Stuck = class {
      state = "configured";
      decodeQueueSize = 0;
      constructor(
        private readonly init: { output: (frame: unknown) => void },
      ) {}
      configure() {}
      decode(chunk: { timestamp: number; duration: number }) {
        // 只吐出第一格，之後卡住。
        if (chunk.timestamp === 0)
          queueMicrotask(() => this.init.output({ ...chunk, close() {} }));
        else this.decodeQueueSize++;
      }
      async flush() {}
      close() {}
    } as unknown as typeof VideoDecoder;
    let clock = 0;
    const decoder = new SlotDecoder(
      model,
      slots,
      0,
      Stuck,
      { codec: "hev1" },
      () => (clock += 50),
    );
    const error = await decoder
      .decode(
        0,
        () => undefined,
        () => {},
        () => undefined,
      )
      .catch((e: unknown) => e);
    decoder.close();
    expect(error).toBeInstanceOf(DecoderSlotError);
    expect((error as DecoderSlotError).slot).toMatchObject({
      index: 0,
      received: 1,
      completion: "timeout",
    });
  });
});
