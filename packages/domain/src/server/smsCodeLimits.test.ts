import { afterEach, describe, expect, it, vi } from "vitest";

import { countSmsCodeSend, SMS_CODES_PER_BUSINESS_DAY, SMS_CODES_PER_HOUR, type SmsCodeLimit } from "./smsCodeLimits";

/** Counters in memory that behave like the Redis script: all or nothing. */
function memoryCounter() {
  const counts = new Map<string, number>();
  return async (limits: readonly SmsCodeLimit[]) => {
    const full = limits.findIndex((limit) => (counts.get(`${limit.name}:${limit.key}`) ?? 0) >= limit.limit);
    if (full >= 0) return full + 1;
    for (const limit of limits) counts.set(`${limit.name}:${limit.key}`, (counts.get(`${limit.name}:${limit.key}`) ?? 0) + 1);
    return 0;
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("countSmsCodeSend", () => {
  it("allows a business's codes up to its daily limit, then refuses them", async () => {
    const context = { db: {} as never, smsCodeCounter: memoryCounter() };
    for (let sent = 0; sent < SMS_CODES_PER_BUSINESS_DAY; sent += 1) expect(await countSmsCodeSend(context, { businessId: "business-1" })).toBeNull();
    expect(await countSmsCodeSend(context, { businessId: "business-1" })).toBe("business_limit");
    // Another business still has its own day.
    expect(await countSmsCodeSend(context, { businessId: "business-2" })).toBeNull();
  });

  it("refuses every business once the hourly limit across businesses is reached", async () => {
    const context = { db: {} as never, smsCodeCounter: memoryCounter() };
    for (let sent = 0; sent < SMS_CODES_PER_HOUR; sent += 1) expect(await countSmsCodeSend(context, { businessId: `business-${sent}` })).toBeNull();
    expect(await countSmsCodeSend(context, { businessId: "business-new" })).toBe("global_limit");
  });

  it("refuses when the counter fails, so an outage doesn't lift the limits", async () => {
    const context = { db: {} as never, smsCodeCounter: async () => { throw new Error("Redis is down."); } };
    expect(await countSmsCodeSend(context, { businessId: "business-1" })).toBe("unavailable");
  });

  it("refuses in production without a counter, and allows local runs", async () => {
    expect(await countSmsCodeSend({ db: {} as never }, { businessId: "business-1" })).toBeNull();
    vi.stubEnv("NODE_ENV", "production");
    expect(await countSmsCodeSend({ db: {} as never }, { businessId: "business-1" })).toBe("unavailable");
  });
});
