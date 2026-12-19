import { describe, expect, it, vi } from "vitest";

vi.mock("@lobbystack/db", async () => ({
  ...(await import("../packages/db/src/schema/index")),
  createDatabaseClient: vi.fn(),
  enqueueOutbox: vi.fn(),
  withBusinessTransaction: vi.fn(),
}));
vi.mock("@lobbystack/domain", () => ({ sharedSmsSender: () => null }));

import { classifyAbandonedTrial, parseAbandonedTrialArgs } from "./release-abandoned-trial-numbers";

const NOW = new Date("2026-12-19T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

describe("release-abandoned-trial-numbers", () => {
  it("defaults to dry-run with 3-day incomplete and 7-day inactive cutoffs", () => {
    expect(parseAbandonedTrialArgs([])).toEqual({
      execute: false,
      incompleteDays: 3,
      inactiveDays: 7,
    });
  });

  it("parses execute and custom day flags", () => {
    expect(parseAbandonedTrialArgs(["--execute", "--incomplete-days", "2", "--inactive-days", "10"])).toEqual({
      execute: true,
      incompleteDays: 2,
      inactiveDays: 10,
    });
  });

  it("flags incomplete onboarding trials older than 3 days even if they placed calls", () => {
    expect(classifyAbandonedTrial({
      onboardingStage: "meet",
      createdAt: daysAgo(4),
      startedAt: daysAgo(4),
      phoneCallCount: 2,
      incompleteDays: 3,
      inactiveDays: 7,
      now: NOW,
    })).toBe("incomplete_onboarding");
  });

  it("flags completed onboarding trials older than 7 days with zero phone calls", () => {
    expect(classifyAbandonedTrial({
      onboardingStage: "complete",
      createdAt: daysAgo(8),
      startedAt: daysAgo(8),
      phoneCallCount: 0,
      incompleteDays: 3,
      inactiveDays: 7,
      now: NOW,
    })).toBe("zero_calls");
  });

  it("keeps recent or active trials untouched", () => {
    expect(classifyAbandonedTrial({
      onboardingStage: "meet",
      createdAt: daysAgo(2),
      startedAt: daysAgo(2),
      phoneCallCount: 0,
      incompleteDays: 3,
      inactiveDays: 7,
      now: NOW,
    })).toBeNull();

    expect(classifyAbandonedTrial({
      onboardingStage: "complete",
      createdAt: daysAgo(10),
      startedAt: daysAgo(10),
      phoneCallCount: 1,
      incompleteDays: 3,
      inactiveDays: 7,
      now: NOW,
    })).toBeNull();
  });
});
