/**
 * Countries the hosted dashboard gives no new account, no phone number and no
 * free trial to, read from the browser's time zone: the countries under
 * comprehensive US sanctions, and the countries the owner closed to signups.
 * A sighting in one of them means no free trial, ever, for that account,
 * workspace or device. Keep the list here only.
 */
export const BLOCKED_COUNTRIES: ReadonlySet<string> = new Set([
  ...["CU", "IR", "KP", "SY"], // SANCTIONED_COUNTRIES
  ...["BD", "PK", "EG", "TN", "MA", "KE", "NP", "IN", "SG"],
]);

/** The countries under comprehensive US sanctions, which no network gets a number from either. */
export const SANCTIONED_COUNTRIES: ReadonlySet<string> = new Set(["CU", "IR", "KP", "SY"]);

/** Whether `country`, an ISO 3166 code in any case, is a blocked country. */
export function isBlockedCountry(country: string | null | undefined): boolean {
  return Boolean(country) && BLOCKED_COUNTRIES.has(country!.trim().toUpperCase());
}
