import { demoSnapshot } from "@lobbystack/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ snapshot: vi.fn(), requireOperator: vi.fn() }));

vi.mock("@lobbystack/domain", async (original) => ({
  ...(await original<typeof import("@lobbystack/domain")>()),
  getBusinessSnapshotForAgent: mocks.snapshot,
}));
vi.mock("@/lib/domain-context", () => ({ createWorkerDomainContext: () => ({ db: {} }) }));
vi.mock("@/lib/operator-request", () => ({ requireOperator: mocks.requireOperator }));

import { GET, OPTIONS } from "./route";

const withNumber = { ...demoSnapshot, contactChannels: { phoneNumber: "+15815020392" } };
const withoutNumber = { ...demoSnapshot, contactChannels: {}, agents: [] };

function ask(query = "", headers: Record<string, string> = {}) {
  return GET(new Request(`https://app.lobbystack.test/api/voice/live/availability${query}`, { headers }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DEPLOYMENT_MODE", "cloud");
  vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "cf-ipcountry");
  vi.stubEnv("NUMBER_REGISTRATION_COUNTRIES", "");
  vi.stubEnv("WEB_CALL_ALLOWED_ORIGINS", "https://lobbystack.test");
  mocks.requireOperator.mockResolvedValue({ businessId: "biz_1" });
  mocks.snapshot.mockResolvedValue(withoutNumber);
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/voice/live/availability", () => {
  it("offers the landing demo where numbers are sold, and nowhere else, without saying why", async () => {
    const allowed = await ask("", { "cf-ipcountry": "US", origin: "https://lobbystack.test" });
    expect(await allowed.json()).toEqual({ available: true });
    for (const country of ["BD", "XX", "T1"]) {
      const refused = await ask("", { "cf-ipcountry": country, origin: "https://lobbystack.test" });
      expect(refused.status).toBe(200);
      const text = await refused.text();
      expect(JSON.parse(text)).toEqual({ available: false });
      expect(text).not.toContain(country);
    }
  });

  it("offers the demo when no trusted country came with the request", async () => {
    expect(await (await ask("", { origin: "https://lobbystack.test" })).json()).toEqual({ available: true });
    vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "");
    expect(await (await ask("", { "cf-ipcountry": "BD" })).json()).toEqual({ available: true });
  });

  it("never restricts a self-hosted server", async () => {
    vi.stubEnv("DEPLOYMENT_MODE", "self_hosted_standard");
    expect(await (await ask("", { "cf-ipcountry": "BD" })).json()).toEqual({ available: true });
    expect(await (await ask("?businessId=biz_1", { "cf-ipcountry": "BD" })).json()).toEqual({ available: true });
  });

  it("is never cached, and lets the marketing site read it", async () => {
    const response = await ask("", { "cf-ipcountry": "US", origin: "https://lobbystack.test" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://lobbystack.test");
    expect((await ask("", { origin: "https://evil.example" })).headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await OPTIONS(new Request("https://app.lobbystack.test/api/voice/live/availability", { method: "OPTIONS", headers: { origin: "https://lobbystack.test" } }));
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://lobbystack.test");
  });

  it("answers the operator's test call with the exception for a business with a number", async () => {
    const refused = await ask("?businessId=biz_1", { "cf-ipcountry": "BD" });
    expect(await refused.json()).toEqual({ available: false });
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.requireOperator).toHaveBeenCalled();
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1" });

    mocks.snapshot.mockResolvedValue(withNumber);
    expect(await (await ask("?businessId=biz_1", { "cf-ipcountry": "BD" })).json()).toEqual({ available: true });

    // A country where numbers are sold needs no snapshot.
    mocks.snapshot.mockClear();
    expect(await (await ask("?businessId=biz_1", { "cf-ipcountry": "US" })).json()).toEqual({ available: true });
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });

  it("refuses a business question from someone signed out", async () => {
    mocks.requireOperator.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const response = await ask("?businessId=biz_1", { "cf-ipcountry": "BD" });
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
