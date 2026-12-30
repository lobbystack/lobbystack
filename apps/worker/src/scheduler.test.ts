import { describe, expect, it, vi } from "vitest";

import type { JobQueue } from "@lobbystack/jobs";

import { configureSchedulers, type Schedule, type SchedulerBusiness } from "./scheduler";

function fakeQueues() {
  const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
  const removeJobScheduler = vi.fn().mockResolvedValue(true);
  const queue = { upsertJobScheduler, removeJobScheduler };
  const queues = new Map<JobQueue, never>([["maintenance", queue as never], ["default", queue as never], ["critical", queue as never]]);
  return { queues: queues as never, upsertJobScheduler, removeJobScheduler };
}

const allCapabilities = {
  openRegistration: true,
  hasCalendar: true,
  hasInstagram: true,
  hasReclaimableNumber: true,
  hasNumberSweep: true,
  hasPendingStorage: true,
  hasWebsiteSource: true,
  hasApiHistory: true,
} satisfies Omit<SchedulerBusiness, "id" | "active">;

describe("worker schedulers", () => {
  it("creates tenant-scoped schedules and one orphan recovery job for all businesses", async () => {
    const { queues, upsertJobScheduler, removeJobScheduler } = fakeQueues();

    await configureSchedulers(queues, [
      { id: "business-a", active: true, ...allCapabilities },
      { id: "business-b", active: true, ...allCapabilities },
    ]);

    expect(upsertJobScheduler).toHaveBeenCalledTimes(40);
    const tenantCalls = upsertJobScheduler.mock.calls.filter((call) => call[2].data.businessId !== null);
    expect(tenantCalls).toHaveLength(28);
    expect(tenantCalls.filter((call) => call[2].data.type === "api.retention")).toHaveLength(2);
    for (const call of tenantCalls) {
      expect(call[2].data.businessId).toMatch(/^business-[ab]$/);
      expect(call[2].data.recurring).toBe(true);
    }
    // Calls left without a worker are found within about a minute, by one job.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "live.recoverOrphans").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["live-orphan-recovery", { every: 60_000 }, "critical", null],
    ]);
    // The per-business recovery schedulers from before go away.
    expect(removeJobScheduler.mock.calls.map((call) => call[0]).sort()).toEqual(["live-orphan-recovery:business-a", "live-orphan-recovery:business-b"]);
    expect(upsertJobScheduler.mock.calls.find((call) => call[2].data.type === "affiliate.generatePayoutRun")?.[2].data).toEqual(expect.objectContaining({ businessId: null, recurring: true }));
    expect(upsertJobScheduler.mock.calls.find((call) => call[2].data.type === "prospectDemo.expire")?.[2].data).toEqual(expect.objectContaining({ businessId: null, recurring: true }));
    // Partners' numbers are charged by one hourly job across every partner.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "billing.chargePartnerNumbers").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["partner-number-charges", { every: 60 * 60_000 }, "maintenance", null],
    ]);
    // Businesses' extra numbers are charged by one hourly job across every business.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "billing.chargeExtraNumbers").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["extra-number-charges", { every: 60 * 60_000 }, "maintenance", null],
    ]);
    // Plans are compared with Polar by one daily job across every business.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "billing.syncPolar").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["polar-billing-sync", { every: 24 * 60 * 60_000 }, "maintenance", null],
    ]);
    // Numbers are compared with each carrier account's list by one daily job across every business.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "phoneNumber.reconcileCarrier").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["carrier-number-reconcile", { every: 24 * 60 * 60_000 }, "maintenance", null],
    ]);
    // So are their lifecycles: one hourly job sends every partner the clock.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "partnerLifecycle.advance").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["partner-lifecycle", { every: 60 * 60_000 }, "maintenance", null],
    ]);
    // The Partner endpoints' idempotency records go by one hourly job across every partner.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "api.partnerRetention").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["partner-api-retention", { every: 60 * 60_000 }, "maintenance", null],
    ]);
    // The free trial marks outlive their businesses, so one hourly job prunes them all.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "numberTrial.pruneMarks").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["number-trial-marks-retention", { every: 60 * 60_000 }, "maintenance", null],
    ]);
    // Partners' own domains are checked by one job a minute across every partner.
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "partnerDomain.check").map((call) => [call[0], call[1], call[2].data.queue, call[2].data.businessId])).toEqual([
      ["partner-domain-check", { every: 60_000 }, "maintenance", null],
    ]);
  });

  it("keeps a busy business's housekeeping jobs off the minute", async () => {
    const { queues, upsertJobScheduler } = fakeQueues();

    await configureSchedulers(queues, [{ id: "a", active: true, hasWebsiteSource: true }]);

    const every = (name: string) => upsertJobScheduler.mock.calls.find((call) => call[0] === name)?.[1]?.every;
    expect(every("operator-daily-summary:a")).toBe(60 * 60_000);
    expect(every("outbox-backlog-sample:a")).toBe(5 * 60_000);
    expect(every("telemetry-flush:a")).toBe(5 * 60_000);
    // The weekly website reads are queued by an hourly check; each source's own slot spreads them across the week.
    expect(every("website-refresh:a")).toBe(60 * 60_000);
  });

  it("skips empty feature sweeps on a dormant business without those features while keeping retention, updates, and telemetry", async () => {
    const { queues, upsertJobScheduler, removeJobScheduler } = fakeQueues();

    await configureSchedulers(queues, [{ id: "dormant", active: false }]);

    expect(removeJobScheduler.mock.calls.map((call) => call[0]).sort()).toEqual([
      "api-retention:dormant",
      "calendar-reconcile:dormant",
      "instagram-token-refresh:dormant",
      "live-orphan-recovery:dormant",
      "number-registration-sweep:dormant",
      "number-trial-sweep:dormant",
      "operator-daily-summary:dormant",
      "outbox-backlog-sample:dormant",
      "pending-upload-cleanup:dormant",
      "phone-number-reclaim:dormant",
      "unit-economics-rollup:dormant",
      "website-refresh:dormant",
    ]);
    const tenantCalls = upsertJobScheduler.mock.calls.filter((call) => call[2].data.businessId === "dormant");
    expect(tenantCalls.map((call) => [call[0], call[1]]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["privacy-retention-sweep:dormant", { every: 24 * 60 * 60_000 }],
      ["product-updates:dormant", { every: 24 * 60 * 60_000 }],
      ["telemetry-flush:dormant", { every: 60 * 60_000 }],
    ]);
  });

  it("keeps active-feature sweeps running on a dormant business when it has trials, Instagram, or open registrations", async () => {
    const { queues, upsertJobScheduler } = fakeQueues();

    await configureSchedulers(queues, [{ id: "dormant", active: false, openRegistration: true, hasNumberSweep: true, hasInstagram: true }]);

    // A trial must still end, and its emails go out, when the owner stops calling.
    expect(upsertJobScheduler).toHaveBeenCalledWith("number-trial-sweep:dormant", { every: 60 * 60_000 }, expect.anything());
    // Instagram tokens lapse after 60 days even when nobody opens the workspace.
    expect(upsertJobScheduler).toHaveBeenCalledWith("instagram-token-refresh:dormant", { every: 24 * 60 * 60_000 }, expect.anything());
    // A carrier's review of the business's documents is read every half hour, used or not.
    expect(upsertJobScheduler).toHaveBeenCalledWith("number-registration-sweep:dormant", { every: 30 * 60_000 }, expect.anything());
  });

  it("calls Redis on a refresh only for what changed", async () => {
    const { queues, upsertJobScheduler, removeJobScheduler } = fakeQueues();
    const applied = new Map<string, Schedule>();
    await configureSchedulers(queues, [{ id: "a", active: true }, { id: "b", active: true, ...allCapabilities }], applied);
    upsertJobScheduler.mockClear();
    removeJobScheduler.mockClear();

    await configureSchedulers(queues, [{ id: "a", active: true }, { id: "b", active: true, ...allCapabilities }], applied);
    expect(upsertJobScheduler).not.toHaveBeenCalled();
    expect(removeJobScheduler).not.toHaveBeenCalled();

    // b goes dormant while keeping its capabilities: per-minute/unit-economics stop and hourly sweeps slow down.
    await configureSchedulers(queues, [{ id: "a", active: true }, { id: "b", active: false, ...allCapabilities }], applied);
    expect(removeJobScheduler.mock.calls.map((call) => call[0]).sort()).toEqual(["operator-daily-summary:b", "outbox-backlog-sample:b", "unit-economics-rollup:b"]);
    expect(upsertJobScheduler.mock.calls.map((call) => [call[0], call[1]]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["api-retention:b", { every: 24 * 60 * 60_000 }],
      ["privacy-retention-sweep:b", { every: 24 * 60 * 60_000 }],
      ["product-updates:b", { every: 24 * 60 * 60_000 }],
      ["telemetry-flush:b", { every: 60 * 60_000 }],
      ["website-refresh:b", { every: 24 * 60 * 60_000 }],
    ]);
    upsertJobScheduler.mockClear();
    removeJobScheduler.mockClear();

    // b leaves the list: the schedulers it still has go, and nothing else changes.
    await configureSchedulers(queues, [{ id: "a", active: true }], applied);
    expect(upsertJobScheduler).not.toHaveBeenCalled();
    expect(removeJobScheduler.mock.calls.map((call) => call[0]).sort()).toEqual([
      "api-retention:b",
      "calendar-reconcile:b",
      "instagram-token-refresh:b",
      "number-registration-sweep:b",
      "number-trial-sweep:b",
      "pending-upload-cleanup:b",
      "phone-number-reclaim:b",
      "privacy-retention-sweep:b",
      "product-updates:b",
      "telemetry-flush:b",
      "website-refresh:b",
    ]);
    expect([...applied.keys()].some((name) => name.endsWith(":b"))).toBe(false);
  });

  it("reads a business's number registrations only while one is being submitted or in review", async () => {
    const { queues, upsertJobScheduler, removeJobScheduler } = fakeQueues();
    const applied = new Map<string, Schedule>();

    await configureSchedulers(queues, [{ id: "none", active: true }, { id: "open", active: false, openRegistration: true }], applied);
    expect(upsertJobScheduler.mock.calls.filter((call) => call[2].data.type === "numberRegistration.sweep").map((call) => [call[0], call[1]])).toEqual([["number-registration-sweep:open", { every: 30 * 60_000 }]]);
    // A scheduler an earlier release left for the other business goes.
    expect(removeJobScheduler).toHaveBeenCalledWith("number-registration-sweep:none");
    upsertJobScheduler.mockClear();
    removeJobScheduler.mockClear();

    // The review ends in one and a registration starts in the other.
    await configureSchedulers(queues, [{ id: "none", active: true, openRegistration: true }, { id: "open", active: false }], applied);
    expect(upsertJobScheduler.mock.calls.map((call) => [call[0], call[1]])).toEqual([["number-registration-sweep:none", { every: 30 * 60_000 }]]);
    expect(removeJobScheduler.mock.calls.map((call) => call[0])).toEqual(["number-registration-sweep:open"]);
  });

  it("tries a failed call again on the next refresh without re-applying succeeded schedulers", async () => {
    const { queues, upsertJobScheduler } = fakeQueues();
    const applied = new Map<string, Schedule>();
    upsertJobScheduler.mockRejectedValueOnce(new Error("Redis is down"));
    await expect(configureSchedulers(queues, [], applied)).rejects.toThrow("Redis is down");
    upsertJobScheduler.mockClear();

    await configureSchedulers(queues, [], applied);
    expect(upsertJobScheduler.mock.calls.map((call) => call[0])).toEqual(["prospect-demo-expiry"]);
  });

  it("does not register tenant jobs when no businesses are available", async () => {
    const upsertJobScheduler = vi.fn();
    const queues = new Map([["maintenance", { upsertJobScheduler }] as never, ["default", { upsertJobScheduler }] as never]);

    await configureSchedulers(queues as never);

    expect(upsertJobScheduler).toHaveBeenCalledTimes(11);
    expect(upsertJobScheduler.mock.calls.map((call) => call[2].data)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "affiliate.generatePayoutRun", businessId: null }),
      // Kept tokens go a week after a disconnect in any business, listed or not.
      expect.objectContaining({ type: "calendar.sweepRetired", businessId: null }),
      expect.objectContaining({ type: "prospectDemo.expire", businessId: null }),
      expect.objectContaining({ type: "billing.chargePartnerNumbers", businessId: null }),
      expect.objectContaining({ type: "partnerLifecycle.advance", businessId: null }),
      expect.objectContaining({ type: "partnerDomain.check", businessId: null }),
      expect.objectContaining({ type: "api.partnerRetention", businessId: null }),
      expect.objectContaining({ type: "numberTrial.pruneMarks", businessId: null }),
      expect.objectContaining({ type: "phoneNumber.reconcileCarrier", businessId: null }),
    ]));
  });
});
