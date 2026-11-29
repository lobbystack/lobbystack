import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { WEBSITE_REFRESH_INTERVAL_MS, websiteRefreshDue, websiteRefreshSlotStart } from "./websiteCrawls";

const HOUR = 60 * 60_000;

describe("the weekly website refresh slot", () => {
  it("falls in the past week, at the same point every week", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    const id = randomUUID();
    const slot = websiteRefreshSlotStart(id, now);
    expect(slot.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(now.getTime() - slot.getTime()).toBeLessThan(WEBSITE_REFRESH_INTERVAL_MS);
    expect(websiteRefreshSlotStart(id, new Date(now.getTime() + WEBSITE_REFRESH_INTERVAL_MS)).getTime()).toBe(slot.getTime() + WEBSITE_REFRESH_INTERVAL_MS);
  });

  it("spreads sources across the week", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    const days = new Set(Array.from({ length: 200 }, () => Math.floor((now.getTime() - websiteRefreshSlotStart(randomUUID(), now).getTime()) / (24 * HOUR))));
    expect(days.size).toBe(7);
  });

  it("is due once a slot passes a source's last read, and not again until the next one", () => {
    const id = randomUUID();
    const now = new Date("2026-11-28T12:00:00Z");
    const slot = websiteRefreshSlotStart(id, now);
    expect(websiteRefreshDue(id, new Date(slot.getTime() - 2 * 24 * HOUR), now)).toBe(true);
    expect(websiteRefreshDue(id, new Date(slot.getTime() + 1), new Date(slot.getTime() + 2 * HOUR))).toBe(false);
    // A read just before the slot, such as one the owner asked for, counts for this week.
    expect(websiteRefreshDue(id, new Date(slot.getTime() - HOUR), new Date(slot.getTime() + HOUR))).toBe(false);
  });
});
