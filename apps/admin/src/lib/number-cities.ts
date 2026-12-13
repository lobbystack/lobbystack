import "server-only";

import type { soldNumberKind } from "@lobbystack/shared";

import { getTelephony } from "./telephony";

// The carrier's city list changes rarely, and each listing is a signed request to it, so one answer serves every
// business for ten minutes.
type NumberKind = ReturnType<typeof soldNumberKind>;

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; cities: Promise<string[]> }>();

/** The cities a number can be ordered in, from the carrier or from a listing made in the last ten minutes. */
export function numberOrderCities(countryCode: string, kind: NumberKind): Promise<string[]> {
  const key = `${countryCode}:${kind}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.cities;
  const cities = getTelephony().assignedNumbers.listCities({ countryCode, kind });
  cache.set(key, { at: Date.now(), cities });
  // A failed listing isn't kept, so the next request asks again.
  cities.catch(() => {
    if (cache.get(key)?.cities === cities) cache.delete(key);
  });
  return cities;
}

/** Empties the city cache. Tests only. */
export function resetNumberOrderCitiesForTests(): void {
  cache.clear();
}
