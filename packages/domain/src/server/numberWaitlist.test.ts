import { describe, expect, it, vi } from "vitest";

vi.mock("./numberTrials", () => ({ numberCountries: vi.fn(() => ["US", "CA", "SG"]) }));
vi.mock("./numberRegistrationCountries", () => ({ numberRegistrationCountries: vi.fn(() => ["FR", "ES", "IT", "IN"]) }));

import { numberWaitlistOpenCountries } from "./numberWaitlist";

const twilio = { TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000", TWILIO_AUTH_TOKEN: "test-token" };

describe("numberWaitlistOpenCountries", () => {
  it("counts the number and registration countries, never a blocked one even when the settings list it", () => {
    expect(numberWaitlistOpenCountries(twilio)).toEqual(["US", "CA", "FR", "ES", "IT"]);
  });

  it("leaves out a country routed to a carrier without credentials", () => {
    expect(numberWaitlistOpenCountries({ ...twilio, TELEPHONY_NUMBERS: "ES:telnyx,IT:telnyx,*:twilio" })).toEqual(["US", "CA", "FR"]);
  });

  it("counts no country when no carrier has credentials", () => {
    expect(numberWaitlistOpenCountries({})).toEqual([]);
  });
});
