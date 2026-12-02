import { createHash } from "node:crypto";

export type FixedWindowCounter = {
  name: string;
  key: string;
  limit: number;
  windowSeconds: number;
};

/** One counter in `namespace`, keyed by a digest of `key` and the current window. */
export function fixedWindowCounter(namespace: string, name: string, key: string, limit: number, windowSeconds: number, now = Date.now()): FixedWindowCounter {
  const bucket = Math.floor(now / (windowSeconds * 1_000));
  const digest = createHash("sha256").update(key).digest("hex");
  return { name, key: `${process.env.REDIS_PREFIX ?? "lobbystack"}:${namespace}:${name}:${digest}:${bucket}`, limit, windowSeconds };
}

// Check every counter first, then count the request against all of them, so a
// rejected request consumes no quota.
export const FIXED_WINDOW_SCRIPT = `
  for index, key in ipairs(KEYS) do
    local count = tonumber(redis.call('GET', key) or '0')
    if count >= tonumber(ARGV[index * 2 - 1]) then return index end
  end
  for index, key in ipairs(KEYS) do
    local count = redis.call('INCR', key)
    if count == 1 then redis.call('EXPIRE', key, tonumber(ARGV[index * 2])) end
  end
  return 0
`;

/** The slice of an ioredis client the counters use. */
export type FixedWindowRedis = { eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> };

/**
 * Counts one request against every counter at once, or none when one is
 * full. Returns 0 when it counted, or the 1-based index of the first full
 * counter. Throws when Redis fails.
 */
export async function countFixedWindows(redis: FixedWindowRedis, counters: readonly FixedWindowCounter[]): Promise<number> {
  if (counters.length === 0) return 0;
  const args = counters.flatMap((counter) => [String(counter.limit), String(counter.windowSeconds + 1)]);
  return Number(await redis.eval(FIXED_WINDOW_SCRIPT, counters.length, ...counters.map((counter) => counter.key), ...args));
}
