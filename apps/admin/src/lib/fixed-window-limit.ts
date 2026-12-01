import type { SmsCodeCounter } from "@lobbystack/domain";
import { countFixedWindows, fixedWindowCounter } from "@lobbystack/jobs";

import { readyRedis } from "./redis";

export type FixedWindowLimit = {
  name: string;
  key: string;
  limit: number;
  windowSeconds: number;
  reason: string;
};

export type FixedWindowResult =
  | { allowed: true }
  | { allowed: false; status: 429 | 503; reason: string };

/** One counter in `namespace`, keyed by a digest of `key` and the current window. */
export function fixedWindowLimit(namespace: string, name: string, key: string, maximum: number, windowSeconds: number, reason: string): FixedWindowLimit {
  return { ...fixedWindowCounter(namespace, name, key, maximum, windowSeconds), reason };
}

/**
 * Counts one request against every limit, or reports the first exhausted one.
 * A rejected request consumes no quota. Without REDIS_URL outside production
 * every request is allowed; in production a missing or failing Redis rejects
 * with 503.
 */
export async function enforceFixedWindow(limits: FixedWindowLimit[]): Promise<FixedWindowResult> {
  try {
    const store = await readyRedis();
    if (!store) throw new Error("REDIS_URL is required for rate limiting.");
    const blockedIndex = await countFixedWindows(store, limits);
    if (blockedIndex > 0) return { allowed: false, status: 429, reason: limits[blockedIndex - 1]?.reason ?? "rate_limit" };
    return { allowed: true };
  } catch {
    if (process.env.NODE_ENV !== "production" && !process.env.REDIS_URL) return { allowed: true };
    return { allowed: false, status: 503, reason: "rate_limit_unavailable" };
  }
}

/**
 * The domain's verification-code counters over the admin's Redis. Without
 * REDIS_URL outside production it counts nothing, so local sends go out.
 * Otherwise a missing or failing Redis throws, and the domain refuses the send.
 */
export const adminSmsCodeCounter: SmsCodeCounter = async (limits) => {
  const store = await readyRedis();
  if (!store) {
    if (process.env.NODE_ENV !== "production") return 0;
    throw new Error("REDIS_URL is required to count verification codes.");
  }
  return await countFixedWindows(store, limits.map((limit) => fixedWindowCounter("sms-codes", limit.name, limit.key, limit.limit, limit.windowSeconds)));
};
