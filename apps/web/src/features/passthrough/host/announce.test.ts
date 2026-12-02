import { expect, it, vi } from "vitest";
import { deferred } from "../../transport/p2p/test-fixtures";
import { AnnounceQueue } from "./announce";
import { source } from "./peer-session.fixtures";

it.each([false, true])(
  "舊片段較晚完成（失敗=%s）時仍公布已入列的新片段",
  async (rejectOld) => {
    const oldSource = await source();
    const pending =
      deferred<Awaited<ReturnType<typeof oldSource.store.segment>>>();
    let current = {
      ...oldSource,
      store: {
        ...oldSource.store,
        tracks: () => [0] as (0 | 1)[],
        segment: () => pending.promise,
      },
    };
    const deliver = vi.fn();
    const onError = vi.fn();
    const queue = new AnnounceQueue({
      source: () => current,
      active: () => true,
      deliver,
      yieldTick: async () => {},
      onError,
    });
    queue.enqueue(0);
    queue.clear();
    current = {
      ...current,
      config: 2,
      store: {
        ...current.store,
        segment: async () => ({ bytes: new Uint8Array(2), pieces: [] }),
      },
    };
    queue.enqueue(0);
    if (rejectOld) pending.reject(new Error("舊來源已取消"));
    else pending.resolve({ bytes: new Uint8Array(1), pieces: [] });
    await vi.waitFor(() =>
      expect(deliver).toHaveBeenCalledExactlyOnceWith({
        type: "seg",
        config: 2,
        index: 0,
        tracks: [{ track: 0, size: 2, pieces: [] }],
      }),
    );
    expect(onError).not.toHaveBeenCalled();
  },
);
