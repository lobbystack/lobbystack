import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("@lobbystack/domain", async (original) => ({ ...(await original<typeof import("@lobbystack/domain")>()), previewProspectDemo: fixture.preview }));
vi.mock("@/lib/domain-context", () => ({ createDomainContext: () => ({ db: "app" }) }));

import { POST } from "./route";

const partnerId = "5b1f6c43-34a5-4a8e-9a43-6c1f8d5f1c11";
const preview = (headers: Record<string, string>) => POST(new Request("http://localhost/api/demo/preview", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ token: "token" }) }));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.preview.mockResolvedValue({ state: "invalid" });
});

it("reads a demo on the brand the proxy resolved, and on the host's brand when it resolved none", async () => {
  await preview({ "x-lobbystack-brand": `partner:${partnerId}`, "x-lobbystack-brand-origin": "https://bright.portal.example.test" });
  expect(fixture.preview).toHaveBeenLastCalledWith({ db: "app" }, "token", { kind: "partner", partnerId });
  await preview({ "x-lobbystack-brand": "host" });
  expect(fixture.preview).toHaveBeenLastCalledWith({ db: "app" }, "token", { kind: "host" });
  // A client can't name a partner's brand itself: the proxy strips any it sends, and a half-formed one reads as the host's.
  await preview({ "x-lobbystack-brand": `partner:${partnerId}` });
  expect(fixture.preview).toHaveBeenLastCalledWith({ db: "app" }, "token", { kind: "host" });
});

it("tells the page whether this browser may call the demo, without saying why", async () => {
  fixture.preview.mockResolvedValue({ state: "active", businessName: "Acme", businessSlug: "acme" });
  vi.stubEnv("DEPLOYMENT_MODE", "cloud");
  vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "cf-ipcountry");
  vi.stubEnv("NUMBER_REGISTRATION_COUNTRIES", "");
  const refused = await preview({ "cf-ipcountry": "BD" });
  expect(refused.headers.get("cache-control")).toBe("private, no-store");
  const text = await refused.text();
  expect(JSON.parse(text)).toEqual({ state: "active", businessName: "Acme", businessSlug: "acme", browserCalls: false });
  expect(text).not.toContain("BD");
  expect(await (await preview({ "cf-ipcountry": "US" })).json()).toMatchObject({ browserCalls: true });
  expect(await (await preview({})).json()).toMatchObject({ browserCalls: true });
});

afterEach(() => vi.unstubAllEnvs());
