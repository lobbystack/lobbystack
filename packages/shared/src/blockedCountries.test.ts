import { expect, it } from "vitest";

import { BLOCKED_COUNTRIES, isBlockedCountry, SANCTIONED_COUNTRIES } from "./blockedCountries";

it("blocks the sanctioned countries and the ones closed to signups, in any case", () => {
  for (const country of ["BD", "PK", "EG", "TN", "MA", "KE", "NP", "IN", "SG", "CU", "IR", "KP", "SY"]) expect(isBlockedCountry(country.toLowerCase()), country).toBe(true);
  for (const country of ["US", "CA", "PR", "GB", "NZ", "AU", "", null, undefined]) expect(isBlockedCountry(country), String(country)).toBe(false);
  for (const country of SANCTIONED_COUNTRIES) expect(BLOCKED_COUNTRIES.has(country)).toBe(true);
});
