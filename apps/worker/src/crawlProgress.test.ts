import { describe, expect, it, vi } from "vitest";

import { throttledCrawlProgress } from "./crawlProgress";

describe("throttledCrawlProgress", () => {
  it("writes at most once per interval, skips unchanged counts and waits for the write in flight", async () => {
    let now = 0;
    const writes: Array<{ fetched: number; total: number }> = [];
    let finish: (value: boolean) => void = () => undefined;
    const write = vi.fn((progress: { fetched: number; total: number }) => { writes.push(progress); return new Promise<boolean>((resolve) => { finish = resolve; }); });
    const progress = throttledCrawlProgress(write, { intervalMs: 2500, now: () => now });

    progress.report({ fetched: 1, total: 5 });
    now = 3000;
    // A write is still in flight, so this one waits for the next report.
    progress.report({ fetched: 2, total: 5 });
    finish(true);
    await progress.settle();
    progress.report({ fetched: 3, total: 5 });
    finish(true);
    await progress.settle();
    now = 4000;
    progress.report({ fetched: 4, total: 5 });
    now = 6000;
    progress.report({ fetched: 3, total: 5 });
    now = 9000;
    progress.report({ fetched: 5, total: 5 });
    finish(true);
    await expect(progress.settle()).resolves.toBe(true);
    expect(writes).toEqual([{ fetched: 1, total: 5 }, { fetched: 3, total: 5 }, { fetched: 5, total: 5 }]);
  });

  it("stops writing once a write finds the read is no longer this job's", async () => {
    let now = 0;
    const write = vi.fn(async () => false);
    const progress = throttledCrawlProgress(write, { now: () => now });
    progress.report({ fetched: 1, total: 5 });
    await expect(progress.settle()).resolves.toBe(false);
    now = 60_000;
    progress.report({ fetched: 2, total: 5 });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps going when a write throws", async () => {
    let now = 0;
    const write = vi.fn().mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue(true);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const progress = throttledCrawlProgress(write, { now: () => now });
    progress.report({ fetched: 1, total: 5 });
    await expect(progress.settle()).resolves.toBe(true);
    now = 3000;
    progress.report({ fetched: 2, total: 5 });
    await progress.settle();
    expect(write).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });
});
