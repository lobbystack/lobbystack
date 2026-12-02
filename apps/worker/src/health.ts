import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { SchemaStatus } from "@lobbystack/db";

export type WorkerHealthState = {
  ready: boolean;
  redis: boolean;
  database: boolean;
  /** "behind" until the database has every migration this image ships. */
  schema: "unknown" | "current" | "behind" | "failed";
  /** Set while behind, when the database can say how many are missing. */
  missingMigrations?: number;
  storage: boolean;
  activeJobs: number;
  /** Shutting down: readiness fails so nothing new is sent here. */
  draining: boolean;
};

export type ExtraRouteHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;

export function applySchemaStatus(state: WorkerHealthState, status: SchemaStatus): void {
  state.schema = status.state;
  if (status.state === "behind" && status.missingMigrations !== null) state.missingMigrations = status.missingMigrations;
  else delete state.missingMigrations;
}

export function isReady(state: WorkerHealthState): boolean {
  return state.ready && state.schema === "current" && state.redis && state.database && state.storage && !state.draining;
}

export function startHealthServer(port: number, state: WorkerHealthState, extraRoutes?: ExtraRouteHandler): Server {
  const server = createServer(async (request, response) => {
    if (extraRoutes && await extraRoutes(request, response)) return;
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/health/live") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === "/health/ready") {
      const ok = isReady(state);
      response.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok, ...state }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  // "::" accepts IPv4 too; Railway private networking reaches the worker over IPv6.
  server.listen(port, "::");
  return server;
}
