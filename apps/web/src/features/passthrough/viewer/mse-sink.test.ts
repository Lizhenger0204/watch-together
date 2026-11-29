import { expect, it, vi } from "vitest";
import { appendWithQuotaRetry, MseSink, QuotaError } from "./mse-sink";

it("retries the same append only after trimming the old buffer", async () => {
  const append = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new QuotaError())
    .mockResolvedValueOnce(undefined);
  let finishTrim!: () => void;
  const trim = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishTrim = resolve;
      }),
  );
  const pending = appendWithQuotaRetry(append, trim);
  await Promise.resolve();
  expect(append).toHaveBeenCalledTimes(1);
  expect(trim).toHaveBeenCalledTimes(1);
  finishTrim();
  await pending;
  expect(append).toHaveBeenCalledTimes(2);
});

it("reports the second quota error so the viewer can restart its epoch", async () => {
  const append = vi
    .fn<() => Promise<void>>()
    .mockRejectedValue(new QuotaError());
  const trim = vi.fn(async () => {});
  await expect(appendWithQuotaRetry(append, trim)).rejects.toBeInstanceOf(
    QuotaError,
  );
  expect(append).toHaveBeenCalledTimes(2);
  expect(trim).toHaveBeenCalledTimes(1);
});

it("cancels queued trim, reset and end-of-stream work when the media source detaches", async () => {
  let detached = false;
  const remove = vi.fn();
  const abort = vi.fn();
  const endOfStream = vi.fn();
  const buffer = Object.assign(new EventTarget(), {
    updating: false,
    remove,
    abort,
  });
  Object.defineProperty(buffer, "buffered", {
    get() {
      if (detached) throw new DOMException("detached", "InvalidStateError");
      return { length: 1 };
    },
  });
  const media = Object.assign(new EventTarget(), {
    readyState: "open",
    addSourceBuffer: () => buffer,
    endOfStream,
  });
  vi.stubGlobal(
    "MediaSource",
    class {
      constructor() {
        return media;
      }
    },
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const sink = new MseSink({ video: "video/mp4", offset: 0 });
    media.dispatchEvent(new Event("sourceopen"));
    const jobs = [sink.trim(1), sink.reset(), sink.endOfStream()];
    sink.destroy();
    detached = true;
    media.readyState = "closed";
    media.dispatchEvent(new Event("sourceclose"));
    await Promise.all(jobs);
    expect(remove).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(endOfStream).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
