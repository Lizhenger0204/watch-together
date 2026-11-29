import { expect, it, vi } from "vitest";
import { appendWithQuotaRetry, QuotaError } from "./mse-sink";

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
