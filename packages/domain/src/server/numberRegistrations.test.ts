import { describe, expect, it } from "vitest";

import { isNumberRegistrationCountry, numberRegistrationCountries } from "./numberRegistrations";

describe("numberRegistrationCountries", () => {
  it("opens no country until NUMBER_REGISTRATION_COUNTRIES lists it", () => {
    expect(numberRegistrationCountries({})).toEqual([]);
    expect(isNumberRegistrationCountry("FR", {})).toBe(false);
  });

  it("keeps Serbia off for the five-country launch, and opens it only when RS is listed", () => {
    const launch = { NUMBER_REGISTRATION_COUNTRIES: "FR,DE,MX,ES,IT" };
    expect(numberRegistrationCountries(launch)).toEqual(["FR", "DE", "MX", "ES", "IT"]);
    expect(isNumberRegistrationCountry("RS", launch)).toBe(false);
    expect(isNumberRegistrationCountry("RS", { NUMBER_REGISTRATION_COUNTRIES: "FR,RS" })).toBe(true);
  });

  it("ignores countries this flow doesn't support", () => {
    expect(numberRegistrationCountries({ NUMBER_REGISTRATION_COUNTRIES: "fr, gb ,xx" })).toEqual(["FR"]);
  });
});
