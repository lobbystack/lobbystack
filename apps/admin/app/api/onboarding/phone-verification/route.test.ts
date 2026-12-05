import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));
vi.mock("@/lib/telephony", () => ({ getOnboardingPhoneVerifyProvider: () => ({}) }));
vi.mock("@lobbystack/domain", async (original) => ({ neutralRefusal: (await original<typeof import("@lobbystack/domain")>()).neutralRefusal, startOnboardingPhoneVerification: fixture.start }));

import { resetFakeOperator } from "@/lib/operator-request.fake";
import { neutralRefusal } from "@lobbystack/domain";
import { POST } from "./route";

const send = async (body: Record<string, unknown>) => {
  const response = await POST(new Request("http://localhost:3000/api/onboarding/phone-verification?businessId=business", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
  return { status: response.status, body: await response.json() as unknown };
};
const refused = { status: 422, body: { error: "This number can't be verified. Try another one.", code: "phone_not_accepted" } };

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeOperator();
  fixture.start.mockResolvedValue({ attemptId: "attempt-1" });
});

it("refuses a mobile from another country than the one picked without saying why, and texts nothing", async () => {
  expect(await send({ phoneNumber: "+12125550123", countryCode: "CA" })).toEqual(refused);
  expect(fixture.start).not.toHaveBeenCalled();
});

it.each(["phone_voip_refused", "phone_not_mobile", "phone_country_mismatch", "phone_country_unsupported", "trial_phone_used"])("answers the phone step's %s refusal with phone_not_accepted", async (reason) => {
  fixture.start.mockRejectedValue(neutralRefusal(reason));
  expect(await send({ phoneNumber: "+14165550123", countryCode: "CA" })).toEqual(refused);
});

it("starts the text for a mobile from the country picked", async () => {
  expect(await send({ phoneNumber: "+14165550123", countryCode: "CA" })).toEqual({ status: 202, body: { attemptId: "attempt-1", phoneE164: "+14165550123" } });
});
