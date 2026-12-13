import { LEGACY_TIME_ZONE_COUNTRIES, TIME_ZONES_BY_COUNTRY } from "./timezoneCountryData";

export type SupportedNumberMarketCountry = "US" | "CA" | "PR" | "GB" | "AU" | "NZ" | "RS";

export type BusinessNumberMarket = {
  countryCode: SupportedNumberMarketCountry;
  areaCode?: string;
  regionCode?: string;
  city?: string;
  source: "selection" | "business_location" | "default";
};

const supportedNumberMarketCountries = new Set<string>(["US", "CA", "PR", "GB", "AU", "NZ", "RS"]);

const zoneCountries = new Map<string, string>([
  ...Object.entries(TIME_ZONES_BY_COUNTRY).flatMap(([country, zones]) => zones.map((zone) => [zone, country] as const)),
  ...Object.entries(LEGACY_TIME_ZONE_COUNTRIES),
]);

/**
 * The ISO country an IANA time zone belongs to, such as RS for
 * Europe/Belgrade, whether or not LobbyStack sells numbers there. Zones with
 * no country, such as UTC, give undefined.
 */
export function countryCodeForTimezone(timezone: string | null | undefined): string | undefined {
  const normalized = timezone?.trim();
  if (!normalized) return undefined;
  return zoneCountries.get(normalized);
}

// US territories Cloudflare and the time zones report as countries of their
// own. Their phone numbers are US numbers, so a trial there gets one. Puerto
// Rico keeps its own numbers.
const US_NUMBER_TERRITORIES = new Set(["VI", "GU", "AS", "MP"]);
// Jersey, Guernsey and the Isle of Man have their own ISO codes and time
// zones, and UK +44 numbers.
const GB_NUMBER_TERRITORIES = new Set(["JE", "GG", "IM"]);

/** The country whose numbers a place uses: the US for a US territory, GB for a Crown Dependency, else the place itself. */
export function numberCountryOf(country: string | null): string | null {
  if (country && US_NUMBER_TERRITORIES.has(country)) return "US";
  if (country && GB_NUMBER_TERRITORIES.has(country)) return "GB";
  return country;
}

/** The country whose numbers the time zone's place uses, when LobbyStack sells numbers there. */
export function countryCodeForBusinessTimezone(
  timezone: string | null | undefined,
): SupportedNumberMarketCountry | undefined {
  const country = numberCountryOf(countryCodeForTimezone(timezone) ?? null);
  return country && supportedNumberMarketCountries.has(country) ? country as SupportedNumberMarketCountry : undefined;
}

// Number inventory no longer depends on a personal verified phone. An explicit
// picker selection wins; otherwise seed from the workspace timezone, then fall
// back to the default supported country.
export function resolveBusinessNumberMarket(input: {
  selection?: { countryCode?: string; areaCode?: string; city?: string; regionCode?: string } | undefined;
  timezone?: string | null;
}): BusinessNumberMarket {
  const requested = input.selection?.countryCode?.trim().toUpperCase();
  if (requested && supportedNumberMarketCountries.has(requested)) {
    return {
      countryCode: requested as SupportedNumberMarketCountry,
      ...(input.selection?.areaCode ? { areaCode: input.selection.areaCode } : {}),
      ...(input.selection?.city ? { city: input.selection.city } : {}),
      ...(input.selection?.regionCode ? { regionCode: input.selection.regionCode } : {}),
      source: "selection",
    };
  }
  const inferred = countryCodeForBusinessTimezone(input.timezone);
  if (inferred) return { countryCode: inferred, source: "business_location" };
  return { countryCode: "US", source: "default" };
}
