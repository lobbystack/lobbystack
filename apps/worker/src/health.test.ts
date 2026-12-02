import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createSchemaReadiness, type SchemaStatus } from "@lobbystack/db";

import { applySchemaStatus, startHealthServer, type WorkerHealthState } from "./health";
import { startingRoutes, waitForSchema } from "./schemaWait";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function healthyState(): WorkerHealthState {
  return { ready: true, schema: "current", redis: true, database: true, storage: true, activeJobs: 0, draining: false };
}

async function serve(state: WorkerHealthState, routes = startingRoutes) {
  const server = startHealthServer(0, state, routes);
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
}

// A readiness answer backed by a fake database, so these run the real cache.
function readinessWith(...answers: Array<number | Error>) {
  const query = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return { rows: [{ missing: answer }] };
  });
  return { readiness: createSchemaReadiness({ pool: { query } as never }, { recheckMs: 0 }), query };
}

describe("worker readiness", () => {
  it("reports ready with every migration applied", async () => {
    const state = healthyState();
    const { readiness } = readinessWith(0);
    applySchemaStatus(state, await readiness.check());
    const response = await (await serve(state))("/health/ready");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, schema: "current" });
  });

  it("reports not ready with a missing migration, and how many", async () => {
    const state = healthyState();
    const { readiness } = readinessWith(3);
    applySchemaStatus(state, await readiness.check());
    const response = await (await serve(state))("/health/ready");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, schema: "behind", missingMigrations: 3 });
  });

  it("reports not ready when the database check fails", async () => {
    const state = healthyState();
    const { readiness } = readinessWith(new Error("connect ECONNREFUSED"));
    applySchemaStatus(state, await readiness.check());
    state.database = false;
    const response = await (await serve(state))("/health/ready");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, database: false, schema: "failed" });
  });

  it("drops the missing count once the schema has caught up", () => {
    const state = healthyState();
    applySchemaStatus(state, { state: "behind", missingMigrations: 2 });
    applySchemaStatus(state, { state: "current" });
    expect(state).not.toHaveProperty("missingMigrations");
    expect(state.schema).toBe("current");
  });

  it("answers call routes with 503 while starting, and leaves health routes alone", async () => {
    const request = await serve({ ...healthyState(), ready: false, schema: "behind" });
    const attach = await request("/internal/live/attach", { method: "POST", body: "{}" });
    expect(attach.status).toBe(503);
    expect(attach.headers.get("connection")).toBe("close");
    expect((await request("/health/live")).status).toBe(200);
    expect((await request("/health/ready")).status).toBe(503);
  });
});

describe("waiting for the schema at startup", () => {
  it("returns at once when the schema is current, without logging", async () => {
    const { readiness, query } = readinessWith(0);
    const log = vi.fn();
    const sleep = vi.fn(async (_ms: number) => undefined);
    const state = { ...healthyState(), schema: "unknown" as const } satisfies WorkerHealthState;
    await waitForSchema(readiness, state, { log, sleep });
    expect(state.schema).toBe("current");
    expect(query).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("rechecks until the migrate service has run, logging each change once", async () => {
    const { readiness, query } = readinessWith(2, 2, 2, 1, 0);
    const log = vi.fn();
    const sleep = vi.fn(async (_ms: number) => undefined);
    const states: SchemaStatus["state"][] = [];
    const state: WorkerHealthState = { ...healthyState(), ready: false, schema: "unknown" };
    await waitForSchema(readiness, state, { intervalMs: 5_000, log, sleep: async (ms) => { states.push(state.schema as SchemaStatus["state"]); await sleep(ms); } });
    expect(query).toHaveBeenCalledTimes(5);
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledWith(5_000);
    expect(states).toEqual(["behind", "behind", "behind", "behind"]);
    expect(log.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      { event: "worker.schema_wait", schema: "behind", missingMigrations: 2 },
      { event: "worker.schema_wait", schema: "behind", missingMigrations: 1 },
      { event: "worker.schema_current" },
    ]);
    expect(state.schema).toBe("current");
  });

  it("keeps waiting through a database error instead of throwing", async () => {
    const { readiness } = readinessWith(new Error("connect ECONNREFUSED"), 0);
    const log = vi.fn();
    const state: WorkerHealthState = { ...healthyState(), schema: "unknown" };
    await waitForSchema(readiness, state, { log, sleep: async () => undefined });
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({ event: "worker.schema_wait", schema: "failed" });
    expect(state.schema).toBe("current");
  });
});
