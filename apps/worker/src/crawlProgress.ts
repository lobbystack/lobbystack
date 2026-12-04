/** How far a running website read is: pages fetched so far, out of the pages it expects. */
export type CrawlProgress = { fetched: number; total: number };
export type CrawlProgressListener = (progress: CrawlProgress) => void;

/** The fewest milliseconds between two progress writes for one read. */
export const CRAWL_PROGRESS_INTERVAL_MS = 2500;

/**
 * Turns the crawler's progress reports into writes, at most one every
 * `intervalMs`, one at a time, and only when the counts changed. Once a write
 * says the read is no longer this job's (cancelled, finished or replaced),
 * the rest are dropped. A write that throws is dropped too: the read goes on.
 * `settle` waits for the write in flight and says whether the read is still
 * this job's, so the next stage's write can't land before it.
 */
export function throttledCrawlProgress(
  write: (progress: CrawlProgress) => Promise<boolean>,
  options: { intervalMs?: number; now?: () => number } = {},
): { report: CrawlProgressListener; settle: () => Promise<boolean> } {
  const intervalMs = options.intervalMs ?? CRAWL_PROGRESS_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastAt = Number.NEGATIVE_INFINITY;
  let last: CrawlProgress | null = null;
  let pending: Promise<void> | null = null;
  let current = true;
  return {
    report(progress) {
      if (!current || pending) return;
      if (last && last.fetched === progress.fetched && last.total === progress.total) return;
      const at = now();
      if (at - lastAt < intervalMs) return;
      lastAt = at;
      last = progress;
      pending = write(progress).then(
        (stillCurrent) => { if (!stillCurrent) current = false; },
        (error: unknown) => { console.error("[knowledge] crawl progress write failed", error instanceof Error ? error.name : "unknown"); },
      ).finally(() => { pending = null; });
    },
    async settle() {
      await pending;
      return current;
    },
  };
}
