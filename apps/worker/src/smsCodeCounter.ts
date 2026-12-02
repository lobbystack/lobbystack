import type { SmsCodeCounter } from "@lobbystack/domain";
import { countFixedWindows, createRedisConnection, fixedWindowCounter } from "@lobbystack/jobs";

// The worker's connection retries forever, so a call waits at most this long for Redis before the domain refuses the code.
const COUNT_TIMEOUT_MS = 2_000;

let store: ReturnType<typeof createRedisConnection> | undefined;

/** The domain's verification-code counters over the worker's Redis. A slow or failing Redis throws, and the domain refuses the send. */
export const workerSmsCodeCounter: SmsCodeCounter = async (limits) => {
  if (!store) {
    store = createRedisConnection({ prefix: process.env.REDIS_PREFIX ?? "lobbystack" });
    store.on("error", () => undefined);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Redis didn't answer in time.")), COUNT_TIMEOUT_MS); });
  try {
    return await Promise.race([countFixedWindows(store, limits.map((limit) => fixedWindowCounter("sms-codes", limit.name, limit.key, limit.limit, limit.windowSeconds))), timeout]);
  } finally {
    clearTimeout(timer);
  }
};
