import { sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createDatabaseClient } from "./client";
import { inOrder } from "./in-order";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("inOrder integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

/** The most queries one connection had sent and not yet finished at the same time. */
function trackOverlap(pool: Pool) {
  const state = { peak: 0 };
  pool.on("connect", (connection: PoolClient) => {
    const query = connection.query;
    let inFlight = 0;
    connection.query = function (this: PoolClient, ...args: unknown[]) {
      inFlight += 1;
      state.peak = Math.max(state.peak, inFlight);
      const result = Reflect.apply(query, this, args) as unknown;
      if (result && typeof (result as Promise<unknown>).finally === "function") return (result as Promise<unknown>).finally(() => { inFlight -= 1; });
      inFlight -= 1;
      return result;
    } as typeof connection.query;
  });
  return state;
}

const overlap = client ? trackOverlap(client.pool) : { peak: 0 };
const pause = sql`select pg_sleep(0.02)`;

describe.skipIf(!testUrl)("one transaction's queries against PostgreSQL", () => {
  it("send one query at a time through inOrder", async () => {
    const warning = vi.spyOn(process, "emitWarning");
    overlap.peak = 0;
    await client!.db.transaction(async (tx) => {
      await inOrder([() => tx.execute(pause), () => tx.execute(pause), () => tx.execute(pause)]);
    });
    expect(overlap.peak).toBe(1);
    expect(warning.mock.calls.map((call) => String(call[0]))).not.toContainEqual(expect.stringContaining("already executing a query"));
    warning.mockRestore();
  });

  it("queue on the one connection through Promise.all, which pg deprecates", async () => {
    // pg prints the warning once per process, so this test must be the first
    // in its file to run queries together.
    const warning = vi.spyOn(process, "emitWarning");
    overlap.peak = 0;
    await client!.db.transaction(async (tx) => {
      await Promise.all([tx.execute(pause), tx.execute(pause), tx.execute(pause)]);
    });
    expect(overlap.peak).toBe(3);
    expect(warning.mock.calls.map((call) => String(call[0]))).toContainEqual(expect.stringContaining("Calling client.query() when the client is already executing a query is deprecated"));
    warning.mockRestore();
  });
});
