import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ insert: vi.fn(), values: vi.fn(), select: vi.fn(), update: vi.fn() }));

const domain = vi.hoisted(() => ({ requireActiveAgentInTransaction: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", async (original) => ({ ...await original<typeof import("@lobbystack/domain")>(), ...domain }));

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { GET, PATCH, POST } from "./route";

beforeEach(() => {
  resetFakeOperator();
  fakeOperator.tx = { insert: mocks.insert, select: mocks.select, update: mocks.update };
});

/** The row each lookup reads: the agent's for one named, then the business's telemetry setting. */
const business = (row: Record<string, unknown>) => mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [row] }) }) });

const request = (body: Record<string, unknown> = {}) => new Request("https://admin.test/api/widget-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("widget key issuance gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.values.mockReturnValue({
        returning: async () => [{
          id: "00000000-0000-4000-8000-000000000001",
          status: "active",
          label: null,
          allowedOrigins: [],
          config: {},
          lastUsedAt: null,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        }],
    });
    mocks.insert.mockReturnValue({ values: mocks.values });
    // The business has telemetry off unless a test turns it on, so the key is the only insert.
    business({ telemetryEnabled: false });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("issues a key with no setting to turn website chat on", async () => {
    vi.stubEnv("WIDGET_KEY_ISSUANCE_ENABLED", "");
    const response = await POST(request({ allowedOrigins: ["https://business.test"] }));
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; key: { key: string } };
    expect(body).toMatchObject({ ok: true });
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    // The key is kept beside its hash so the dashboard can show the snippet again.
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({ keyValue: body.key.key }));
  });

  it("issues a key for the agent named, after checking the business has it", async () => {
    const agentId = "00000000-0000-4000-8000-0000000000aa";
    domain.requireActiveAgentInTransaction.mockResolvedValue({ id: agentId });
    mocks.values.mockReturnValue({ returning: async () => [{ id: "00000000-0000-4000-8000-000000000001", agentId, status: "active", label: null, allowedOrigins: [], config: {}, lastUsedAt: null, createdAt: new Date("2026-01-01T00:00:00.000Z") }] });
    const response = await POST(request({ allowedOrigins: [], agentId }));
    expect(response.status).toBe(200);
    expect(domain.requireActiveAgentInTransaction).toHaveBeenCalledWith(expect.anything(), "business", agentId);
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({ agentId }));
    expect(await response.json()).toMatchObject({ record: { agentId } });
  });

  it("leaves the agent to the default without one, and refuses one that isn't a UUID", async () => {
    expect((await POST(request({ allowedOrigins: [] }))).status).toBe(200);
    // The default agent, as a subquery that reads the business's default.
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({ agentId: expect.objectContaining({ queryChunks: expect.any(Array) }) }));
    expect(domain.requireActiveAgentInTransaction).not.toHaveBeenCalled();
    expect((await POST(request({ allowedOrigins: [], agentId: "evening" }))).status).toBe(400);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });

  it("records integration.widget_created with the key, without the key, its label or its origins", async () => {
    business({ telemetryEnabled: true, deploymentMode: "development" });
    const response = await POST(request({ label: "Main website", allowedOrigins: ["https://business.test"] }));
    expect(response.status).toBe(200);
    expect(mocks.insert).toHaveBeenCalledTimes(2);
    expect(mocks.values).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "integration.widget_created",
      businessId: "business",
      properties: expect.objectContaining({ source: "dashboard", primaryAgent: true, allowedOriginCount: 1 }),
    }));
    const event = JSON.stringify(mocks.values.mock.lastCall);
    for (const secret of [(await response.json() as { key: { key: string } }).key.key, "Main website", "business.test"]) expect(event).not.toContain(secret);
  });

  it("refuses an origin without https:// instead of saving one no browser sends", async () => {
    const response = await POST(request({ allowedOrigins: ["https://business.test", "business.test"] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_origin" });
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});

describe("widget key listing", () => {
  it("returns each key so its snippet can be copied again, except revoked and older keys", async () => {
    const row = { status: "active", label: null, allowedOrigins: [], config: {}, lastUsedAt: null, createdAt: new Date("2026-01-01T00:00:00.000Z") };
    mocks.select.mockReturnValue({ from: () => ({ where: () => ({ orderBy: async () => [
      { ...row, id: "00000000-0000-4000-8000-000000000001", keyValue: "wk_live_one", agentId: "00000000-0000-4000-8000-0000000000aa" },
      { ...row, id: "00000000-0000-4000-8000-000000000002", keyValue: "wk_live_two", status: "revoked" },
      { ...row, id: "00000000-0000-4000-8000-000000000003", keyValue: null },
    ] }) }) });
    const response = await GET(new Request("https://admin.test/api/widget-keys"));
    const body = await response.json() as { keys: Array<{ key: string | null }> };
    const { keys } = body;
    expect(keys.map((key) => key.key)).toEqual(["wk_live_one", null, null]);
    // Each key names the agent it answers as.
    expect(keys[0]).toMatchObject({ agentId: "00000000-0000-4000-8000-0000000000aa" });
    expect(body).not.toHaveProperty("issuanceEnabled");
  });
});

describe("widget key updates", () => {
  const keyId = "00000000-0000-4000-8000-000000000001";
  const patch = (body: Record<string, unknown>, id = keyId) => PATCH(new Request(`https://admin.test/api/widget-keys?id=${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const existing = (status: string) => mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: keyId, status }] }) }) });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("answers user mistakes with 400, 404 or 409 and saves nothing", async () => {
    existing("active");
    const typo = await patch({ status: "paused", label: "Site" });
    expect(typo.status).toBe(400);
    expect((await patch({}, "not-a-key")).status).toBe(404);
    existing("revoked");
    const revive = await patch({ status: "active" });
    expect(revive.status).toBe(409);
    expect(await revive.json()).toMatchObject({ code: "widget_key_revoked" });
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
