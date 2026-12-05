import { describe, expect, it, vi } from "vitest";

vi.mock("./numberTrials", () => ({ numberCountries: vi.fn(() => ["US", "CA", "SG"]) }));
vi.mock("./numberRegistrationCountries", () => ({ numberRegistrationCountries: vi.fn(() => ["FR", "IN"]) }));

import { numberWaitlistOpenCountries } from "./numberWaitlist";

describe("numberWaitlistOpenCountries", () => {
  it("counts the number and registration countries, never a blocked one even when the settings list it", () => {
    expect(numberWaitlistOpenCountries({})).toEqual(["US", "CA", "FR"]);
  });
});
