import { afterAll, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";

import { createDatabaseClient, type DatabaseRole } from "./client";
import { RAW_MIGRATIONS, SCHEMA_MIGRATIONS } from "./migrations/raw-migrations";
import { createSchemaReadiness } from "./schemaReadiness";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Schema readiness integration tests require a dedicated local test database.");
  }
}
const migrator = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await migrator?.pool.end(); });

// A session that runs as the admin's or the worker's own role, as in production.
async function withRole<T>(role: DatabaseRole, run: (session: PoolClient) => Promise<T>): Promise<T> {
  const session = await migrator!.pool.connect();
  try {
    await session.query(`set role ${role}`);
    return await run(session);
  } finally {
    await session.query("reset role").catch(() => undefined);
    session.release();
  }
}

const readinessFor = (session: PoolClient) => createSchemaReadiness({ pool: session }, { recheckMs: 0 });

describe.skipIf(!testUrl)("schema readiness against PostgreSQL", () => {
  it("is current for the admin and worker roles on a migrated database", async () => {
    for (const role of ["lobbystack_app", "lobbystack_worker"] as const) {
      await withRole(role, async (session) => {
        expect(await readinessFor(session).check()).toEqual({ state: "current" });
      });
    }
  });

  it("keeps the migration journal itself unreadable to the runtime roles", async () => {
    await withRole("lobbystack_app", async (session) => {
      await expect(session.query("select name from public.__lobbystack_migrations")).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("is behind while a migration is unrecorded, and current once it's applied", async () => {
    // The last migration before this one: removing its journal row is what a
    // database looks like before the migrate service runs the release.
    const name = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.indexOf("0233_schema_readiness.sql") - 1]!;
    const removed = await migrator!.pool.query<{ name: string; checksum: string; applied_at: Date }>(
      "delete from public.__lobbystack_migrations where name = $1 returning name, checksum, applied_at",
      [name],
    );
    expect(removed.rows).toHaveLength(1);
    const row = removed.rows[0]!;
    try {
      await withRole("lobbystack_worker", async (session) => {
        const readiness = readinessFor(session);
        expect(await readiness.check()).toEqual({ state: "behind", missingMigrations: 1 });
        await migrator!.pool.query(
          "insert into public.__lobbystack_migrations (name, checksum, applied_at) values ($1, $2, $3)",
          [row.name, row.checksum, row.applied_at],
        );
        expect(await readiness.check()).toEqual({ state: "current" });
      });
    } finally {
      await migrator!.pool.query(
        "insert into public.__lobbystack_migrations (name, checksum, applied_at) values ($1, $2, $3) on conflict (name) do nothing",
        [row.name, row.checksum, row.applied_at],
      );
    }
  });

  it("stays current when the database holds migrations from a newer release", async () => {
    const name = `9999_newer_release_${process.pid}.sql`;
    await migrator!.pool.query("insert into public.__lobbystack_migrations (name, checksum) values ($1, 'test')", [name]);
    try {
      await withRole("lobbystack_app", async (session) => {
        expect(await readinessFor(session).check()).toEqual({ state: "current" });
      });
    } finally {
      await migrator!.pool.query("delete from public.__lobbystack_migrations where name = $1", [name]);
    }
  });

  it("counts a lower-numbered migration that lands after a higher one is applied", async () => {
    // Another branch's migration numbered below 0233 merges after 0233 has
    // been applied. The image that ships it waits until migrate records it,
    // and the image without it stays ready once it's recorded.
    const name = `0232_other_branch_${process.pid}.sql`;
    const withOtherBranch = [...RAW_MIGRATIONS, name].sort();
    expect(withOtherBranch.indexOf(name)).toBeLessThan(withOtherBranch.indexOf("0233_schema_readiness.sql"));
    try {
      await withRole("lobbystack_worker", async (session) => {
        const next = createSchemaReadiness({ pool: session }, { recheckMs: 0, expected: withOtherBranch });
        expect(await next.check()).toEqual({ state: "behind", missingMigrations: 1 });
        await migrator!.pool.query("insert into public.__lobbystack_migrations (name, checksum) values ($1, 'test')", [name]);
        expect(await next.check()).toEqual({ state: "current" });
        expect(await readinessFor(session).check()).toEqual({ state: "current" });
      });
    } finally {
      await migrator!.pool.query("delete from public.__lobbystack_migrations where name = $1", [name]);
    }
  });

  it("is behind, count unknown, on a database that predates the readiness function", async () => {
    await withRole("lobbystack_app", async (session) => {
      // Rolled back, so the function is back for every other session.
      await session.query("begin");
      try {
        await session.query("reset role");
        await session.query("drop function app.missing_schema_migrations(text[])");
        await session.query("set local role lobbystack_app");
        expect(await readinessFor(session).check()).toEqual({ state: "behind", missingMigrations: null });
      } finally {
        await session.query("rollback");
      }
    });
  });
});
