import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ outlook: vi.fn(), record: vi.fn() }));
// The fake operator, with the real refusal report behind the fake's list, so the event is recorded as in production.
vi.mock("@/lib/operator-request", async () => {
  const fake = await import("@/lib/operator-request.fake");
  const real = await vi.importActual<typeof import("@/lib/operator-request")>("@/lib/operator-request");
  return { ...fake, reportRefusal: async (...args: Parameters<typeof real.reportRefusal>) => { await fake.reportRefusal(...args); await real.reportRefusal(...args); } };
});
vi.mock("@lobbystack/domain", async (original) => {
  const domain = await original<typeof import("@lobbystack/domain")>();
  return { neutralRefusal: domain.neutralRefusal, publicRefusalCode: domain.publicRefusalCode, refusalReason: domain.refusalReason, recordProductEventBestEffort: fixture.record, browserNumberCountry: () => "CA", numberCountries: () => ["US", "CA"], trialCountries: () => ["US", "CA"], trialPhoneCountries: () => ["US", "CA", "FR"], numberRegistrationCountries: () => ["FR"], verifiedPhone: async () => null, joinNumberWaitlist: vi.fn(), onboardingNumberTrialOutlook: fixture.outlook };
});

import { fakeOperator, reportedRefusals, resetFakeOperator } from "@/lib/operator-request.fake";
import { GET } from "./route";

const read = async () => await (await GET(new Request("http://localhost:3000/api/onboarding/numbers?businessId=business"))).json() as { trialRefusal: string | null; numberRequired: boolean };

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  fakeOperator.tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ timezone: "America/Toronto", deploymentMode: "cloud", partnerId: null }] }) }) }) };
});

const outlook = (refusal: string | null) => fixture.outlook.mockResolvedValue({ verificationNeeded: false, refusal, partnerMember: false, numberCountry: "CA" });

it.each([
  ["trial_already_used", "number_trial_unavailable"],
  ["trial_ip_limited", "number_trial_unavailable"],
  ["trial_device_limited", "number_trial_unavailable"],
  ["trial_not_available", "number_trial_unavailable"],
  ["trial_country_mismatch", "number_trial_unavailable"],
  ["dedicated_number_requires_paid_plan", "number_trial_unavailable"],
  ["number_country_restricted", "number_country_unavailable"],
  ["number_country_unknown", "number_country_unavailable"],
  ["number_country_mismatch", "number_country_unavailable"],
])("shows %s as %s, and reports the reason only to the log and telemetry", async (reason, code) => {
  outlook(reason);
  expect((await read()).trialRefusal).toBe(code);
  expect(reportedRefusals).toEqual(reason === "dedicated_number_requires_paid_plan" ? [] : [{ path: "/api/onboarding/numbers", reason }]);
});

it("records a refused trial as onboarding.request_refused with its reason", async () => {
  outlook("trial_device_limited");
  await read();
  expect(fixture.record).toHaveBeenCalledOnce();
  expect(fixture.record).toHaveBeenCalledWith({ db: "app" }, expect.objectContaining({ name: "onboarding.request_refused", businessId: "business", distinctId: "user:user", properties: { path: "/api/onboarding/numbers", code: "number_trial_unavailable", reason: "trial_device_limited" } }));
});

it("keeps a refusal the owner can act on", async () => {
  outlook("email_verification_required");
  expect((await read()).trialRefusal).toBe("email_verification_required");
  expect(reportedRefusals).toEqual([]);
  expect(fixture.record).not.toHaveBeenCalled();
});

it("hides skipping only for restricted countries", async () => {
  outlook("number_country_restricted");
  expect((await read()).numberRequired).toBe(true);
  for (const refusal of ["number_country_unknown", "number_country_mismatch", "dedicated_number_requires_paid_plan", null]) {
    outlook(refusal);
    expect((await read()).numberRequired).toBe(false);
  }
});

it("lists the countries a free trial's mobile can come from, registration countries included", async () => {
  outlook(null);
  const body = await read() as unknown as { trialCountries: string[]; trialPhoneCountries: string[] };
  expect(body.trialCountries).toEqual(["US", "CA"]);
  expect(body.trialPhoneCountries).toEqual(["US", "CA", "FR"]);
});
