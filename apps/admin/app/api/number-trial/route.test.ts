import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ domain: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@lobbystack/domain", async (original) => ({ publicRefusalCode: (await original<typeof import("@lobbystack/domain")>()).publicRefusalCode, getNumberTrialState: fixture.domain }));

import { resetFakeOperator } from "@/lib/operator-request.fake";
import { GET } from "./route";

function request(headers: Record<string, string>) {
  return new Request("http://localhost:3000/api/number-trial?businessId=business", { headers: { ...headers } });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  resetFakeOperator();
  fixture.domain.mockResolvedValue({ status: "none" });
});

it("passes the trusted country to the trial state, so Home offers a trial only where the number step would", async () => {
  vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "cf-ipcountry");
  const response = await GET(request({ "cf-ipcountry": "bd" }));
  expect(response.status).toBe(200);
  expect(fixture.domain).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ipCountry: "BD" }));
});

it("passes no country when the deployment doesn't trust the header", async () => {
  vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "");
  vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "");
  await GET(request({ "cf-ipcountry": "BD" }));
  expect(fixture.domain).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ipCountry: undefined }));
});

it("passes the browser's time zone, whose country decides where numbers come from", async () => {
  await GET(request({ "x-browser-timezone": "Asia/Dhaka" }));
  expect(fixture.domain).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ browserTimezone: "Asia/Dhaka" }));
  await GET(request({ "x-browser-timezone": "not a zone; drop table" }));
  expect(fixture.domain).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ browserTimezone: null }));
});

it("gives the browser its device cookie, which the trial checks read", async () => {
  vi.stubEnv("NUMBER_CLAIM_TOKEN_SECRET", "s".repeat(40));
  const response = await GET(request({}));
  expect(response.headers.get("set-cookie")).toMatch(/^lobbystack\.device=[^;]+; Path=\/api; HttpOnly/);
});

it.each(["number_country_restricted", "number_country_unavailable", "number_country_unknown", "number_country_mismatch"])("shows %s as number_country_unavailable, never the reason", async (refusal) => {
  fixture.domain.mockResolvedValue({ status: "none", refusal });
  const response = await GET(request({}));
  expect(await response.json()).toEqual({ trial: { status: "none", refusal: "number_country_unavailable" } });
});
