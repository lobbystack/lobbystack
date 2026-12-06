import type { NumberKind } from "@lobbystack/providers/telephony/types";

// The countries where a business registers with the carrier for its own
// number (numberRegistrations.ts), apart from the rest of that module so the
// trial and phone checks can read them without importing it.

/** The countries this flow can open, and the kind of number each sells. */
export const NUMBER_REGISTRATION_KINDS: Readonly<Record<string, NumberKind>> = { FR: "local", DE: "local", MX: "local", ES: "local", IT: "local", RS: "local" };

/** The countries open to this flow on this deployment: NUMBER_REGISTRATION_COUNTRIES, such as `FR,DE,MX`. */
export function numberRegistrationCountries(env: Record<string, string | undefined> = process.env): string[] {
  const listed = (env.NUMBER_REGISTRATION_COUNTRIES ?? "").split(",").map((country) => country.trim().toUpperCase());
  return Object.keys(NUMBER_REGISTRATION_KINDS).filter((country) => listed.includes(country));
}

export function isNumberRegistrationCountry(country: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(country) && numberRegistrationCountries(env).includes(country!.toUpperCase());
}
