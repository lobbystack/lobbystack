import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ recordProductEvent: vi.fn() }));

vi.mock("./productEvents", () => ({ recordProductEvent: mocks.recordProductEvent, recordProductEventBestEffort: mocks.recordProductEvent }));

import { emptyRefreshCounts, recordWebsiteRefreshed } from "./websiteRefresh";

const context = { db: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordProductEvent.mockResolvedValue("event_1");
});

// The worker calls this when a weekly refresh ends (handlers.websiteRefresh.test.ts).
describe("website refresh telemetry", () => {
  it("records knowledge.website_refreshed with the page counts by signal, never an address", async () => {
    const counts = emptyRefreshCounts();
    counts.checked = 9;
    counts.skipped.lastmod = 3;
    counts.skipped.not_modified = 2;
    counts.skipped.fingerprint = 1;
    counts.scraped = 2;
    counts.removed = 1;
    counts.deferred = 1;
    await recordWebsiteRefreshed(context, { businessId: "biz_1", counts });
    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, {
      name: "knowledge.website_refreshed",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
      actorType: "worker",
      properties: { pagesChecked: 9, skippedLastmod: 3, skippedNotModified: 2, skippedFingerprint: 1, skippedScriptRendered: 0, skippedBaseline: 0, skippedUnreadable: 0, pagesScraped: 2, pagesRemoved: 1, pagesDeferred: 1, outOfCredits: false },
    });
  });
});
