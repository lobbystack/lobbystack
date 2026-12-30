import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ assertCountry: vi.fn(), record: vi.fn() }));
vi.mock("@lobbystack/domain", async (original) => {
  const domain = await original<typeof import("@lobbystack/domain")>();
  return {
    NUMBER_REGISTRATION_KINDS: domain.NUMBER_REGISTRATION_KINDS,
    publicRefusalCode: domain.publicRefusalCode,
    refusalReason: domain.refusalReason,
    recordProductEventBestEffort: fixture.record,
    assertNumberRegistrationCountry: fixture.assertCountry,
  };
});
// The real refusal report; only the session and the business are faked.
vi.mock("@/lib/operator-request", async (original) => ({
  ...await original<typeof import("@/lib/operator-request")>(),
  requireOperator: async (request: Request) => ({ request, userId: "user", businessId: "business", domain: { db: "app" } }),
}));
vi.mock("@/lib/auth", () => ({ getSession: async () => null }));
vi.mock("@/lib/domain-context", () => ({ createDomainContext: () => ({ db: "app" }) }));
vi.mock("@/lib/telephony", () => ({
  getTelephony: () => ({
    numbersCarrier: () => "telnyx",
    carriers: { telnyx: { registrar: { requirements: async () => ({ carrier: "telnyx", countryCode: "FR", kind: "local", fields: [], documents: [], address: false, fileTypes: [] }) }, inventory: { getPhoneNumberMonthlyPrice: async () => ({ monthlyCents: 100 }) } } },
  }),
}));

import { GET } from "./route";

const read = async () => await GET(new Request("http://localhost:3000/api/phone-numbers/registrations/requirements?businessId=business&countryCode=FR"));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.assertCountry.mockResolvedValue(undefined);
});

it("reports a refused country's reason to onboarding.request_refused and answers without it", async () => {
  fixture.assertCountry.mockRejectedValue(Object.assign(new Error("Phone numbers aren't available for this workspace in this country."), { status: 409, code: "number_registration_unavailable", reason: "number_country_restricted" }));
  const response = await read();
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "Phone numbers aren't available for this workspace in this country.", code: "number_registration_unavailable" });
  expect(fixture.record).toHaveBeenCalledWith({ db: "app" }, expect.objectContaining({ name: "onboarding.request_refused", businessId: "business", properties: { path: "/api/phone-numbers/registrations/requirements", code: "number_registration_unavailable", reason: "number_country_restricted" } }));
});

it("answers with the requirements and records nothing when the country is open", async () => {
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ requirements: { countryCode: "FR" }, monthlyPriceCents: 100 });
  expect(fixture.record).not.toHaveBeenCalled();
});

it("omits the host's monthly price for a partner-managed business", async () => {
  fixture.assertCountry.mockResolvedValue({ partnerBusiness: true });
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ requirements: { countryCode: "FR" }, monthlyPriceCents: null });
});
