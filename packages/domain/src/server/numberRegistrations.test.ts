import { describe, expect, it } from "vitest";

import { listedNumberRegistrationCountries } from "./numberRegistrationCountries";
import { isNumberRegistrationCountry, numberRegistrationCountries } from "./numberRegistrations";

const twilio = { TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000", TWILIO_AUTH_TOKEN: "test-token" };

describe("numberRegistrationCountries", () => {
  it("opens no country until NUMBER_REGISTRATION_COUNTRIES lists it", () => {
    expect(numberRegistrationCountries(twilio)).toEqual([]);
    expect(isNumberRegistrationCountry("FR", twilio)).toBe(false);
  });

  it("keeps Serbia off for the five-country launch, and opens it only when RS is listed", () => {
    const launch = { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "FR,DE,MX,ES,IT" };
    expect(numberRegistrationCountries(launch)).toEqual(["FR", "DE", "MX", "ES", "IT"]);
    expect(isNumberRegistrationCountry("RS", launch)).toBe(false);
    expect(isNumberRegistrationCountry("RS", { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "FR,RS" })).toBe(true);
  });

  it("ignores countries this flow doesn't support", () => {
    expect(numberRegistrationCountries({ ...twilio, NUMBER_REGISTRATION_COUNTRIES: "fr, gb ,xx" })).toEqual(["FR"]);
  });

  it("opens a listed country only when the carrier that sells its numbers has credentials", () => {
    const env = { ...twilio, NUMBER_REGISTRATION_COUNTRIES: "ES,IT,FR", TELEPHONY_NUMBERS: "ES:telnyx,IT:telnyx,*:twilio" };
    expect(numberRegistrationCountries(env)).toEqual(["FR"]);
    expect(isNumberRegistrationCountry("ES", env)).toBe(false);
    expect(isNumberRegistrationCountry("FR", env)).toBe(true);
    expect(numberRegistrationCountries({ ...env, TELNYX_API_KEY: "test-key" })).toEqual(["FR", "ES", "IT"]);
    expect(numberRegistrationCountries({ NUMBER_REGISTRATION_COUNTRIES: "FR" })).toEqual([]);
  });

  it("still lists every supported country the setting names, for the startup check", () => {
    expect(listedNumberRegistrationCountries({ NUMBER_REGISTRATION_COUNTRIES: "ES,IT,FR", TELEPHONY_NUMBERS: "ES:telnyx,IT:telnyx,*:twilio" })).toEqual(["FR", "ES", "IT"]);
  });
});
