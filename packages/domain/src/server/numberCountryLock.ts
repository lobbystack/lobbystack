/**
 * Whether the dashboard offers this person numbers for the business only in
 * their account's first-sighted country (numberCountrySighting.ts): on the
 * cloud, for the business's own team. A partner member setting up one of the
 * partner's businesses picks the country, since partners set up businesses
 * abroad. A self-hosted install buys numbers from its own carrier account,
 * and the API names its own country.
 */
export function numberCountryLocked(input: { deploymentMode: string | null | undefined; partnerMember: boolean }): boolean {
  return !input.partnerMember && input.deploymentMode === "cloud";
}
