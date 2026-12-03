import { vi } from "vitest";

import { browserNumberCountry } from "./trialEligibility";
import type { NumberCountrySighting } from "./numberCountrySighting";

/**
 * The sighting module for unit tests that mock the database row by row: the
 * request's own time zone is the account's first country, as for an account
 * seen once. The integration tests run the real one.
 */
function sighting(browserTimezone: string | null | undefined): NumberCountrySighting {
  const country = browserNumberCountry(browserTimezone);
  return { country, requestCountry: country, refusal: country ? null : "number_country_unknown", trialRefused: false };
}

export const fakeNumberCountrySighting = {
  /** A test of a partner member, whose numbers aren't locked, makes it resolve null. */
  sightDashboardNumberCountry: vi.fn(async (_context: unknown, input: { browserTimezone?: string | null | undefined }): Promise<NumberCountrySighting | null> => sighting(input.browserTimezone)),
  sightNumberCountryInTransaction: async (_tx: unknown, input: { browserTimezone?: string | null | undefined }) => sighting(input.browserTimezone),
  numberCountrySightingsInTransaction: async () => [] as string[],
  recordUserNumberCountryInTransaction: async (_tx: unknown, input: { requestCountry: string | null }) => input.requestCountry,
  recordNumberCountrySightingInTransaction: async () => undefined,
};
