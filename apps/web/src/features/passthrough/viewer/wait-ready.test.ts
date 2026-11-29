import { describe, expect, it } from "vitest";
import { WaitReadiness } from "./wait-ready";

describe("WaitReadiness (appendix I §4)", () => {
  it("only counts frames presented after the boundary and near E", () => {
    const w = new WaitReadiness();
    w.update("1:1:0:1", 1000);
    w.frame({ mediaTime: 12, presentationTime: 990 }, 12); // 界線前提交、界線後回呼
    expect(w.evaluate(1100, true, true).ready).toBe(false);
    w.frame({ mediaTime: 11.5, presentationTime: 1050 }, 12); // 離 E 太遠
    expect(w.evaluate(1100, true, true).ready).toBe(false);
    w.frame({ mediaTime: 12.05, presentationTime: 1060 }, 12);
    expect(w.evaluate(1100, true, true).ready).toBe(true);
  });

  it("is not ready without a valid clock or the needed buffer, and resets on a new key", () => {
    const w = new WaitReadiness();
    w.update("k1", 0);
    w.frame({ mediaTime: 5, presentationTime: 10 }, 5);
    expect(w.evaluate(20, false, true).ready).toBe(false);
    expect(w.evaluate(20, true, false).ready).toBe(false);
    w.update("k2", 30); // 新 epoch／seekId／waitId
    expect(w.evaluate(40, true, true).ready).toBe(false);
  });

  it("asks for one self-seek to E when no frame qualifies, then falls back to seeked + readyState after 1 s", () => {
    const w = new WaitReadiness();
    w.update("k", 0);
    expect(w.evaluate(10, true, true)).toEqual({
      ready: false,
      seekToExpected: true,
    });
    w.seekIssued(20);
    expect(w.evaluate(30, true, true).seekToExpected).toBe(false);
    w.seeked(100, 2, 12.02, 12);
    expect(w.evaluate(500, true, true).ready).toBe(false);
    expect(w.evaluate(1100, true, true).ready).toBe(true);
    const bad = new WaitReadiness();
    bad.update("k", 0);
    bad.seekIssued(20);
    bad.seeked(100, 1, 12, 12); // readyState 不夠
    expect(bad.evaluate(2000, true, true).ready).toBe(false);
  });
});
