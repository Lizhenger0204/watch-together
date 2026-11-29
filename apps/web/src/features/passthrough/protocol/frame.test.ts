import { describe, expect, it } from "vitest";
import { FRAME_HEADER_BYTES, INIT_INDEX, PIECE_BYTES } from "./constants";
import {
  decodeFrame,
  encodeFrame,
  FrameKind,
  framePiece,
  PieceAssembler,
  Track,
  type FrameHeader,
  type FrameTarget,
} from "./frame";

const base: Omit<FrameHeader, "offset"> = {
  kind: FrameKind.segment,
  track: Track.video,
  piece: 1,
  config: 7,
  index: 42,
  reqId: 3,
};
const buf = (bytes: Uint8Array) => bytes.slice().buffer;
const bytes = (n: number, seed = 1) =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

describe("encodeFrame / decodeFrame", () => {
  it("round-trips every field big-endian in a 20-byte header", () => {
    const frame = encodeFrame({ ...base, offset: 0x01020304 }, bytes(5));
    expect(frame.byteLength).toBe(FRAME_HEADER_BYTES + 5);
    expect([...frame.subarray(0, 4)]).toEqual([2, 0, 0, 1]);
    expect([...frame.subarray(16, 20)]).toEqual([1, 2, 3, 4]);
    const decoded = decodeFrame(buf(frame));
    expect(decoded).toMatchObject({
      ok: true,
      header: { ...base, offset: 0x01020304 },
    });
  });

  it("rejects short frames, unknown kind or track, and init with a non-INIT index", () => {
    expect(decodeFrame(new ArrayBuffer(20))).toEqual({
      ok: false,
      reason: "frame-too-short",
    });
    const bad = encodeFrame({ ...base, offset: 0 }, bytes(1));
    bad[0] = 9;
    expect(decodeFrame(buf(bad))).toMatchObject({
      ok: false,
      reason: "frame-kind",
    });
    bad[0] = 2;
    bad[1] = 2;
    expect(decodeFrame(buf(bad))).toMatchObject({
      ok: false,
      reason: "frame-track",
    });
    const init = encodeFrame(
      { ...base, kind: FrameKind.init, offset: 0 },
      bytes(1),
    );
    expect(decodeFrame(buf(init))).toMatchObject({
      ok: false,
      reason: "frame-init-index",
    });
    const initOk = encodeFrame(
      { ...base, kind: FrameKind.init, index: INIT_INDEX, offset: 0 },
      bytes(1),
    );
    expect(decodeFrame(buf(initOk)).ok).toBe(true);
  });

  it("refuses to encode out-of-range fields", () => {
    expect(() =>
      encodeFrame({ ...base, piece: 70000, offset: 0 }, bytes(1)),
    ).toThrow(RangeError);
  });
});

describe("PieceAssembler", () => {
  const active = (size: number): FrameTarget => ({
    status: "active",
    pieceSize: size,
  });

  it("assembles a piece split at chunk size and returns it once complete", () => {
    const piece = bytes(PIECE_BYTES);
    const chunk = 16 * 1024;
    const frames = [...framePiece(base, piece, chunk)];
    expect(frames.every((f) => f.byteLength <= chunk)).toBe(true);
    const assembler = new PieceAssembler(chunk, () => active(PIECE_BYTES));
    const results = frames.map((f) => assembler.push(buf(f)));
    expect(results.slice(0, -1).every((r) => r.type === "partial")).toBe(true);
    const last = results.at(-1)!;
    expect(last.type).toBe("piece");
    if (last.type === "piece") expect(last.data).toEqual(piece);
    expect(assembler.pendingBytes).toBe(0);
  });

  it("counts assembling bytes toward the pending total", () => {
    const assembler = new PieceAssembler(1020, () => active(5000));
    assembler.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(1000))));
    expect(assembler.pendingBytes).toBe(1000);
  });

  it("flags frames above chunk, gaps, overlaps, a non-zero first offset and overruns", () => {
    const make = () => new PieceAssembler(1020, () => active(2000));
    expect(
      make().push(buf(encodeFrame({ ...base, offset: 0 }, bytes(1001)))),
    ).toMatchObject({
      type: "violation",
      reason: "frame-over-chunk",
    });
    expect(
      make().push(buf(encodeFrame({ ...base, offset: 10 }, bytes(10)))),
    ).toMatchObject({
      reason: "frame-offset",
    });
    const gap = make();
    gap.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(100))));
    expect(
      gap.push(buf(encodeFrame({ ...base, offset: 101 }, bytes(10)))),
    ).toMatchObject({
      reason: "frame-not-contiguous",
    });
    const interleave = make();
    interleave.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(100))));
    expect(
      interleave.push(
        buf(encodeFrame({ ...base, piece: 2, offset: 0 }, bytes(10))),
      ),
    ).toMatchObject({ reason: "frame-not-contiguous" });
    const over = new PieceAssembler(1020, () => active(50));
    expect(
      over.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(51)))),
    ).toMatchObject({
      reason: "frame-over-piece",
    });
    const exact = new PieceAssembler(1020, () => active(50));
    expect(
      exact.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(50)))).type,
    ).toBe("piece");
  });

  it("drops a stale request's piece silently and resumes at the next piece boundary", () => {
    let stale = true;
    const assembler = new PieceAssembler(1020, () =>
      stale ? { status: "stale" } : active(30),
    );
    expect(
      assembler.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(500)))).type,
    ).toBe("dropped");
    expect(assembler.pendingBytes).toBe(0);
    expect(
      assembler.push(buf(encodeFrame({ ...base, offset: 500 }, bytes(500))))
        .type,
    ).toBe("dropped");
    stale = false;
    const next = assembler.push(
      buf(encodeFrame({ ...base, reqId: 4, offset: 0 }, bytes(30))),
    );
    expect(next.type).toBe("piece");
  });

  it("drops the rest of a piece after the request is cancelled mid-piece", () => {
    const assembler = new PieceAssembler(1020, () => active(1500));
    assembler.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(1000))));
    assembler.markStale((h) => h.reqId === base.reqId);
    expect(assembler.pendingBytes).toBe(0);
    expect(
      assembler.push(buf(encodeFrame({ ...base, offset: 1000 }, bytes(500))))
        .type,
    ).toBe("dropped");
  });

  it("reports a violation for an unknown request id", () => {
    const assembler = new PieceAssembler(1020, () => ({
      status: "violation",
      reason: "req-unknown",
    }));
    expect(
      assembler.push(buf(encodeFrame({ ...base, offset: 0 }, bytes(5)))),
    ).toEqual({
      type: "violation",
      reason: "req-unknown",
    });
  });
});
