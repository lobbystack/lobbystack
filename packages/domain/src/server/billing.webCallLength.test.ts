import { describe, expect, it } from "vitest";

import { normalizeWebCallMaxDurationMs } from "./billing";

// Engaged website callers lost their call at the old 5-minute limit.
describe("normalizeWebCallMaxDurationMs", () => {
  it("gives a website call 10 minutes unless the deployment sets its own length", () => {
    expect(normalizeWebCallMaxDurationMs(undefined)).toBe(600_000);
    expect(normalizeWebCallMaxDurationMs(0)).toBe(600_000);
    expect(normalizeWebCallMaxDurationMs(Number.NaN)).toBe(600_000);
    expect(normalizeWebCallMaxDurationMs(120_000)).toBe(120_000);
  });

  it("never goes past 30 minutes", () => {
    expect(normalizeWebCallMaxDurationMs(45 * 60_000)).toBe(30 * 60_000);
  });
});
