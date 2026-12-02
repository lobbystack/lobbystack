import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ redis: vi.fn(), missing: vi.fn(), database: vi.fn() }));
vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/db")>(),
  databaseHealthCheck: mocks.database,
}));
vi.mock("@/lib/api-helpers", () => ({
  getAppDatabase: () => ({ pool: { query: async () => ({ rows: [{ missing: await mocks.missing() }] }) } }),
}));
vi.mock("@/lib/storage", () => ({ getStorageProvider: () => ({ ensureReady: async () => undefined }) }));
vi.mock("@/lib/redis", () => ({ readyRedis: mocks.redis }));

// The route keeps the schema answer for the life of the process, so each test
// loads a fresh copy.
async function loadRoute() {
  vi.resetModules();
  return await import("./route");
}

describe("admin readiness", () => {
  beforeEach(() => {
    mocks.redis.mockReset();
    mocks.missing.mockReset().mockResolvedValue(0);
    mocks.database.mockReset().mockResolvedValue({ ok: true });
  });

  it("fails when the configured Redis is unreachable", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockRejectedValue(new Error("Redis readiness timed out."));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, checks: { database: "ok", schema: "ok", storage: "ok", redis: "failed" } });
  });

  it("passes when Redis answers a ping or REDIS_URL is unset outside production", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockResolvedValueOnce({ ping: async () => "PONG" }).mockResolvedValueOnce(undefined);
    expect((await GET()).status).toBe(200);
    expect((await GET()).status).toBe(200);
  });

  it("fails in production when REDIS_URL is unset, since every rate limit would return 503", async () => {
    const { GET } = await loadRoute();
    vi.stubEnv("NODE_ENV", "production");
    mocks.redis.mockResolvedValue(undefined);
    const response = await GET();
    vi.unstubAllEnvs();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ checks: { redis: "failed" } });
  });

  it("fails while the database lacks migrations this image ships, and says how many", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockResolvedValue(undefined);
    mocks.missing.mockResolvedValue(2);
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      service: "lobbystack-admin",
      checks: { database: "ok", schema: "behind", storage: "ok", redis: "ok" },
      missingMigrations: 2,
    });
  });

  it("fails on a database that predates the readiness function, without a count", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockResolvedValue(undefined);
    mocks.missing.mockRejectedValue(Object.assign(new Error("function app.missing_schema_migrations(text[]) does not exist"), { code: "42883" }));
    const response = await GET();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, checks: { schema: "behind" } });
    expect(body).not.toHaveProperty("missingMigrations");
  });

  it("passes once every migration is applied, and checks the schema no more after that", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockResolvedValue(undefined);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, checks: { schema: "ok" } });
    await GET();
    await GET();
    expect(mocks.missing).toHaveBeenCalledTimes(1);
  });

  it("rechecks a schema that's behind only after a few seconds", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const { GET } = await loadRoute();
      mocks.redis.mockResolvedValue(undefined);
      mocks.missing.mockResolvedValueOnce(1).mockResolvedValue(0);
      expect((await GET()).status).toBe(503);
      expect((await GET()).status).toBe(503);
      expect(mocks.missing).toHaveBeenCalledTimes(1);
      vi.setSystemTime(5_000);
      expect((await GET()).status).toBe(200);
      expect(mocks.missing).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails as before when the database is unreachable", async () => {
    const { GET } = await loadRoute();
    mocks.redis.mockResolvedValue(undefined);
    mocks.database.mockResolvedValue({ ok: false });
    mocks.missing.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, checks: { database: "failed", schema: "failed" } });
  });
});
