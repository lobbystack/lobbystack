import { vi } from "vitest";

import { browserNumberCountry } from "./trialEligibility";
import type { DashboardNumberCountry, NumberCountrySighting } from "./numberCountrySighting";

/**
 * The sighting module for unit tests that mock the database row by row: the
 * request's own time zone is the account's and the workspace's first country,
 * as for an account seen once, on the cloud. The integration tests run the
 * real one.
 */
function sighting(browserTimezone: string | null | undefined): NumberCountrySighting {
  const country = browserNumberCountry(browserTimezone);
  return { country, personCountry: country, requestCountry: country, refusal: country ? null : "number_country_unknown", trialRefused: false };
}

export const fakeNumberCountrySighting = {
  /** A test of a partner member, whose numbers aren't locked, makes it resolve a null sighting. */
  sightDashboardNumberCountry: vi.fn(async (_context: unknown, input: { browserTimezone?: string | null | undefined }): Promise<DashboardNumberCountry> => ({ cloud: true, sighting: sighting(input.browserTimezone) })),
  sightNumberCountryInTransaction: async (_tx: unknown, input: { browserTimezone?: string | null | undefined }) => sighting(input.browserTimezone),
  numberCountrySightingsInTransaction: async () => [] as string[],
  recordUserNumberCountryInTransaction: async (_tx: unknown, input: { requestCountry: string | null }) => input.requestCountry,
  recordBusinessNumberCountryInTransaction: async (_tx: unknown, input: { country: string | null }) => input.country,
  recordNumberCountrySightingInTransaction: async () => undefined,
};
