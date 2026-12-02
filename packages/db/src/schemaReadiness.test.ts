import { describe, expect, it, vi } from "vitest";

import { RAW_MIGRATIONS } from "./migrations/raw-migrations";
import { createSchemaReadiness } from "./schemaReadiness";

function fakePool(...answers: Array<number | Error>) {
  const query = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return { rows: [{ missing: answer }] };
  });
  return { client: { pool: { query } } as never, query };
}

function pgError(code: string) {
  return Object.assign(new Error("database error"), { code });
}

describe("schema readiness", () => {
  it("asks for the migrations this build ships", async () => {
    const { client, query } = fakePool(0);
    await createSchemaReadiness(client).check();
    expect(query).toHaveBeenCalledWith("select app.missing_schema_migrations($1::text[]) as missing", [[...RAW_MIGRATIONS]]);
  });

  it("reports behind with the number of missing migrations", async () => {
    const { client } = fakePool(2);
    expect(await createSchemaReadiness(client).check()).toEqual({ state: "behind", missingMigrations: 2 });
  });

  it("reports current when none is missing", async () => {
    const { client } = fakePool(0);
    expect(await createSchemaReadiness(client).check()).toEqual({ state: "current" });
  });

  it("runs no query once the schema has been current", async () => {
    let time = 0;
    const { client, query } = fakePool(0);
    const readiness = createSchemaReadiness(client, { now: () => time });
    await readiness.check();
    time = 60 * 60_000;
    for (let index = 0; index < 5; index += 1) expect(await readiness.check()).toEqual({ state: "current" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rechecks at most once per interval while behind, then keeps current", async () => {
    let time = 0;
    const { client, query } = fakePool(3, 0);
    const readiness = createSchemaReadiness(client, { recheckMs: 5_000, now: () => time });
    expect(await readiness.check()).toEqual({ state: "behind", missingMigrations: 3 });
    time = 4_999;
    expect(await readiness.check()).toEqual({ state: "behind", missingMigrations: 3 });
    expect(query).toHaveBeenCalledTimes(1);
    time = 5_000;
    expect(await readiness.check()).toEqual({ state: "current" });
    time = 20_000;
    expect(await readiness.check()).toEqual({ state: "current" });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("shares one query between probes that arrive together", async () => {
    const { client, query } = fakePool(0);
    const readiness = createSchemaReadiness(client);
    await Promise.all([readiness.check(), readiness.check(), readiness.check()]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("reports behind, count unknown, on a database that predates the readiness function", async () => {
    for (const code of ["42883", "3F000"]) {
      const { client } = fakePool(pgError(code));
      expect(await createSchemaReadiness(client).check()).toEqual({ state: "behind", missingMigrations: null });
    }
  });

  it("reports failed on a database error and retries on the next check", async () => {
    const { client, query } = fakePool(new Error("connect ECONNREFUSED"), 0);
    const readiness = createSchemaReadiness(client);
    expect(await readiness.check()).toEqual({ state: "failed" });
    expect(await readiness.check()).toEqual({ state: "current" });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("reports failed when permission is denied, so a missing grant never reads as ready", async () => {
    const { client } = fakePool(pgError("42501"));
    expect(await createSchemaReadiness(client).check()).toEqual({ state: "failed" });
  });
});
