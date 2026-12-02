import { describe, expect, it, vi } from "vitest";

import { countFixedWindows, fixedWindowCounter, FIXED_WINDOW_SCRIPT } from "./fixedWindow";

describe("fixedWindowCounter", () => {
  it("hashes the key and names the window it falls in", () => {
    const counter = fixedWindowCounter("sms-codes", "business-day", "business-1", 100, 86_400, 86_400_000 * 3 + 5);
    expect(counter.key).toMatch(/^lobbystack:sms-codes:business-day:[0-9a-f]{64}:3$/);
    expect(counter).toMatchObject({ name: "business-day", limit: 100, windowSeconds: 86_400 });
  });
});

describe("countFixedWindows", () => {
  it("sends every key with a [limit, windowSeconds + 1] pair and returns the full counter's index", async () => {
    const redis = { eval: vi.fn().mockResolvedValue(2) };
    const counters = [{ name: "a", key: "k:a", limit: 1, windowSeconds: 60 }, { name: "b", key: "k:b", limit: 5, windowSeconds: 3_600 }];
    await expect(countFixedWindows(redis, counters)).resolves.toBe(2);
    expect(redis.eval).toHaveBeenCalledWith(FIXED_WINDOW_SCRIPT, 2, "k:a", "k:b", "1", "61", "5", "3601");
  });

  it("counts nothing without counters", async () => {
    const redis = { eval: vi.fn() };
    await expect(countFixedWindows(redis, [])).resolves.toBe(0);
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
