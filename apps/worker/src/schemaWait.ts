import type { IncomingMessage, ServerResponse } from "node:http";

import type { SchemaReadiness, SchemaStatus } from "@lobbystack/db";

import { applySchemaStatus, type WorkerHealthState } from "./health";

/**
 * Holds the worker's startup until the database has every migration this
 * image ships. A new worker can start before the migrate service has run; it
 * then takes no jobs and no calls, and reports unready, instead of crashing
 * on a missing column and restarting in a loop. Logs when it starts waiting
 * and whenever the answer changes.
 */
export async function waitForSchema(
  readiness: SchemaReadiness,
  state: WorkerHealthState,
  options: { intervalMs?: number; log?: (line: string) => void; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? 5_000;
  const log = options.log ?? ((line: string) => console.warn(line));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let waited = false;
  let lastLogged: string | undefined;
  for (;;) {
    const status = await readiness.check();
    applySchemaStatus(state, status);
    if (status.state === "current") {
      if (waited) log(JSON.stringify({ event: "worker.schema_current" }));
      return;
    }
    const line = JSON.stringify({ event: "worker.schema_wait", schema: status.state, ...missing(status) });
    if (line !== lastLogged) log(line);
    lastLogged = line;
    waited = true;
    await sleep(intervalMs);
  }
}

function missing(status: SchemaStatus) {
  return status.state === "behind" && status.missingMigrations !== null ? { missingMigrations: status.missingMigrations } : {};
}

/**
 * Answers the internal call routes until the worker has started. A 503 with
 * the connection closed sends the admin to retry elsewhere, as for a draining
 * worker.
 */
export function startingRoutes(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (!path.startsWith("/internal/")) return Promise.resolve(false);
  response.writeHead(503, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ error: "This worker is starting." }));
  return Promise.resolve(true);
}
