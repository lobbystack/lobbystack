import { eq } from "drizzle-orm";

import { businesses, type DatabaseTransaction } from "@lobbystack/db";

import { requireBusinessMembership } from "../authz";
import { numberCountries, type NumberCountry } from "./numberTrials";
import { numberCountryLocked } from "./numberCountryLock";
import { browserNumberCountry } from "./trialEligibility";

/**
 * The countries a dashboard number picker lists for this person and business:
 * only the workspace's own country when their numbers are locked to it
 * (numberCountryLocked), else every country this deployment sells numbers in
 * (numberCountries). `workspaceCountry` is the workspace's first-sighted
 * country, or its time zone's before any sighting, which the first search
 * records. Empty when that country has no numbers, or can't be told.
 */
export function dashboardNumberCountries(input: { locked: boolean; workspaceCountry: string | null }, env: NodeJS.ProcessEnv = process.env): NumberCountry[] {
  const offered = numberCountries(env);
  if (!input.locked) return offered;
  const country = input.workspaceCountry?.toUpperCase() ?? null;
  return offered.filter((code) => code === country);
}

/**
 * dashboardNumberCountries for the dashboard's request, read in the caller's
 * transaction. It records no sighting: the search and the claim do, and keep
 * enforcing the country themselves.
 */
export async function dashboardNumberCountriesInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string }): Promise<NumberCountry[]> {
  const access = await requireBusinessMembership(tx, input);
  const [business] = await tx.select({ deploymentMode: businesses.deploymentMode, timezone: businesses.timezone, numberCountry: businesses.numberCountry }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
  const locked = numberCountryLocked({ deploymentMode: business?.deploymentMode, partnerMember: access.via === "partner" });
  return dashboardNumberCountries({ locked, workspaceCountry: business?.numberCountry ?? browserNumberCountry(business?.timezone) });
}
