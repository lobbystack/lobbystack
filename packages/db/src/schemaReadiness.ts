import type { Pool } from "pg";

import { RAW_MIGRATIONS } from "./migrations/raw-migrations";

/**
 * Whether the database has every migration this build ships.
 * - `current`: none missing. Migrations the build doesn't know, from a newer
 *   release, don't count.
 * - `behind`: the migrate service hasn't run yet. `missingMigrations` is null
 *   when the database predates the function that counts them.
 * - `failed`: the check itself failed, as when the database is down.
 */
export type SchemaStatus =
  | { state: "current" }
  | { state: "behind"; missingMigrations: number | null }
  | { state: "failed" };

export type SchemaReadiness = { check(): Promise<SchemaStatus> };

export type SchemaReadinessOptions = {
  /** How long a `behind` answer is reused before the next query. */
  recheckMs?: number;
  now?: () => number;
  expected?: readonly string[];
};

export const SCHEMA_RECHECK_MS = 5_000;

// Postgres error codes for a function or schema that doesn't exist yet: the
// database predates migration 0233, so it's behind too.
const NOT_MIGRATED_CODES = new Set(["42883", "3F000"]);
const CURRENT: SchemaStatus = { state: "current" };

/**
 * Checks the schema as the caller's own role, through
 * `app.missing_schema_migrations`. Migrations never un-apply, so once the
 * schema is current the answer is kept for the life of the process and later
 * checks run no query. While behind, it queries at most once per `recheckMs`.
 * A failed query isn't kept, so the next check retries.
 */
export function createSchemaReadiness(
  client: { pool: Pick<Pool, "query"> },
  options: SchemaReadinessOptions = {},
): SchemaReadiness {
  const recheckMs = options.recheckMs ?? SCHEMA_RECHECK_MS;
  const now = options.now ?? Date.now;
  const expected = [...(options.expected ?? RAW_MIGRATIONS)];
  let current = false;
  let behind: { status: SchemaStatus; at: number } | undefined;
  let inFlight: Promise<SchemaStatus> | undefined;

  const query = async (): Promise<SchemaStatus> => {
    try {
      const result = await client.pool.query<{ missing: number }>(
        "select app.missing_schema_migrations($1::text[]) as missing",
        [expected],
      );
      const missing = Number(result.rows[0]?.missing);
      if (!Number.isInteger(missing)) return { state: "failed" };
      if (missing === 0) {
        current = true;
        return CURRENT;
      }
      const status: SchemaStatus = { state: "behind", missingMigrations: missing };
      behind = { status, at: now() };
      return status;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === "string" && NOT_MIGRATED_CODES.has(code)) {
        const status: SchemaStatus = { state: "behind", missingMigrations: null };
        behind = { status, at: now() };
        return status;
      }
      return { state: "failed" };
    }
  };

  return {
    async check() {
      if (current) return CURRENT;
      if (behind && now() - behind.at < recheckMs) return behind.status;
      inFlight ??= query().finally(() => { inFlight = undefined; });
      return await inFlight;
    },
  };
}
