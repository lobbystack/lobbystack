import { carrierConfigured, numbersCarrierFor, telephonyRoutes } from "@lobbystack/providers/telephony/config";
import type { NumberKind } from "@lobbystack/providers/telephony/types";

// The countries where a business registers with the carrier for its own
// number (numberRegistrations.ts), apart from the rest of that module so the
// trial and phone checks can read them without importing it.

/** The countries this flow can open, and the kind of number each sells. */
export const NUMBER_REGISTRATION_KINDS: Readonly<Record<string, NumberKind>> = { FR: "local", DE: "local", MX: "local", ES: "local", IT: "local", RS: "local" };

/**
 * The countries NUMBER_REGISTRATION_COUNTRIES lists, such as `FR,DE,MX`, that
 * this flow supports, whether or not their carrier is ready. The startup
 * check reads these to report a listed country it can't open.
 */
export function listedNumberRegistrationCountries(env: Record<string, string | undefined> = process.env): string[] {
  const listed = (env.NUMBER_REGISTRATION_COUNTRIES ?? "").split(",").map((country) => country.trim().toUpperCase());
  return Object.keys(NUMBER_REGISTRATION_KINDS).filter((country) => listed.includes(country));
}

/**
 * The countries open to this flow on this deployment: the listed ones whose
 * carrier, as TELEPHONY_NUMBERS routes them, has credentials. Without them a
 * registration could take a business's documents and never reach the carrier.
 */
export function numberRegistrationCountries(env: Record<string, string | undefined> = process.env): string[] {
  const listed = listedNumberRegistrationCountries(env);
  if (!listed.length) return [];
  const routes = telephonyRoutes(env);
  return listed.filter((country) => carrierConfigured(numbersCarrierFor(routes, country), env));
}

export function isNumberRegistrationCountry(country: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(country) && numberRegistrationCountries(env).includes(country!.toUpperCase());
}
