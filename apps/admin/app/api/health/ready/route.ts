import { NextResponse } from "next/server";

import { createSchemaReadiness, databaseHealthCheck, type SchemaReadiness, type SchemaStatus } from "@lobbystack/db";
import { getAppDatabase } from "@/lib/api-helpers";
import { readyRedis } from "@/lib/redis";
import { getStorageProvider } from "@/lib/storage";

export const dynamic = "force-dynamic";

// One per process: once the schema is current it stays current, so later
// probes run no schema query.
let schemaReadiness: SchemaReadiness | undefined;

export async function GET() {
  try {
    const [database, schema, storage, redis] = await Promise.all([
      databaseHealthCheck(getAppDatabase()),
      // A new admin can start before the migrate service has run. It stays
      // unready until then, so the platform keeps the previous one serving.
      (schemaReadiness ??= createSchemaReadiness(getAppDatabase())).check(),
      getStorageProvider().ensureReady().then(() => true).catch(() => false),
      // Sessions and rate limits live in Redis. Like enforceFixedWindow, only a
      // non-production run may go without REDIS_URL.
      readyRedis().then((store) => {
        if (!store && process.env.NODE_ENV === "production") throw new Error("REDIS_URL is required.");
        return store?.ping();
      }).then(() => true, () => false),
    ]);
    const ok = database.ok && schema.state === "current" && storage && redis;
    return NextResponse.json({
      ok,
      service: "lobbystack-admin",
      checks: { database: database.ok ? "ok" : "failed", schema: schemaCheck(schema), storage: storage ? "ok" : "failed", redis: redis ? "ok" : "failed" },
      ...(schema.state === "behind" && schema.missingMigrations !== null ? { missingMigrations: schema.missingMigrations } : {}),
    }, { status: ok ? 200 : 503 });
  } catch {
    return NextResponse.json({ ok: false, service: "lobbystack-admin", checks: { database: "failed", schema: "failed", storage: "failed", redis: "failed" } }, { status: 503 });
  }
}

function schemaCheck(status: SchemaStatus): "ok" | "behind" | "failed" {
  return status.state === "current" ? "ok" : status.state;
}
