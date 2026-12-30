import { eq, sql } from "drizzle-orm";

import { businesses, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";

import { requireBusinessMembership } from "../authz";
import type { DomainContext } from "./context";
import { numberCountryLocked } from "./numberCountryLock";
import { browserNumberCountry } from "./trialEligibility";

/**
 * Records the account's first-sighted country, unless it has one already, and
 * returns the country it holds. A request from another country gets no
 * number. An account from before sightings were recorded gets the time zone
 * of the oldest workspace it owns, which the dashboard set from the browser;
 * one that owns none gets `requestCountry`. Null when there's neither.
 */
export async function recordUserNumberCountryInTransaction(tx: DatabaseTransaction, input: { userId: string; requestCountry: string | null }): Promise<string | null> {
  const row = (await tx.execute<{ number_country: string | null; earliest_timezone: string | null }>(sql`select number_country, earliest_timezone from app.user_number_country_sighting(${input.userId}::uuid)`)).rows[0];
  if (row?.number_country) return row.number_country;
  const first = browserNumberCountry(row?.earliest_timezone) ?? input.requestCountry;
  if (!first) return null;
  return (await tx.execute<{ country: string | null }>(sql`select app.record_user_number_country(${input.userId}::uuid, ${first}::text) as country`)).rows[0]?.country ?? null;
}

/**
 * Records `country` as the workspace's first-sighted country, the one its
 * team's numbers come from, unless it has one already, and returns the
 * country it holds. For a workspace from before sightings were recorded,
 * callers pass its own time zone's country, which the dashboard set from its
 * creator's browser. A null `country` only reads it.
 */
export async function recordBusinessNumberCountryInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; country: string | null }): Promise<string | null> {
  return (await tx.execute<{ country: string | null }>(sql`select app.record_business_number_country(${input.businessId}::uuid, ${input.userId}::uuid, ${input.country}::text) as country`)).rows[0]?.country ?? null;
}

/**
 * Records that the account, the workspace and the device reported `country`.
 * A workspace's own time zone counts as the workspace's alone (`includeUser`
 * false).
 */
export async function recordNumberCountrySightingInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string | null; deviceHash?: string | null | undefined; country: string; includeUser?: boolean }): Promise<void> {
  await tx.execute(sql`select app.record_number_country_sighting(${input.businessId}::uuid, ${input.userId}::uuid, ${input.deviceHash ?? null}::text, ${input.country}::text, ${input.includeUser ?? true}::boolean)`);
}

/** Every country the account, the workspace or the device ever reported. */
export async function numberCountrySightingsInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; deviceHash?: string | null | undefined }): Promise<string[]> {
  const row = (await tx.execute<{ countries: string[] | null }>(sql`select app.number_country_sightings(${input.businessId}::uuid, ${input.userId}::uuid, ${input.deviceHash ?? null}::text) as countries`)).rows[0];
  return row?.countries ?? [];
}

export type NumberCountrySighting = {
  /** The country numbers come from: the workspace's first-sighted one, which its whole team shares. Null when it can't be told. */
  country: string | null;
  /** The account's first-sighted country, which the request's time zone has to be in. */
  personCountry: string | null;
  /** The country of this request's browser time zone. */
  requestCountry: string | null;
  /**
   * number_country_unknown: the request's time zone names no country.
   * number_country_mismatch: it names another country than the account's first.
   */
  refusal: "number_country_unknown" | "number_country_mismatch" | null;
  /** The account, the workspace or the device reported a country other than `country`, or `country` has no trial numbers, so no free trial. */
  trialRefused: boolean;
};

/**
 * The country a locked dashboard request gets numbers in, decided once: the
 * workspace's first-sighted country, so a team member working from another
 * country gets the workspace's numbers. The request's own time zone has to be
 * in the account's first-sighted country, so changing the device's time zone
 * gets no number. Records the request's country for the account, the
 * workspace and the device first, so a request refused here still counts, and
 * refuses a free trial when any of the three ever reported another country
 * than the workspace's, or the workspace's has no trial numbers.
 */
export async function sightNumberCountryInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined; trialCountries: readonly string[] }): Promise<NumberCountrySighting> {
  const business = (await tx.select({ timezone: businesses.timezone }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
  // A workspace from before sightings counts its own time zone's country.
  const businessCountry = browserNumberCountry(business?.timezone);
  if (businessCountry) await recordNumberCountrySightingInTransaction(tx, { userId: input.userId, businessId: input.businessId, country: businessCountry, includeUser: false });
  const requestCountry = browserNumberCountry(input.browserTimezone);
  if (requestCountry) await recordNumberCountrySightingInTransaction(tx, { userId: input.userId, businessId: input.businessId, deviceHash: input.deviceHash, country: requestCountry });
  const personCountry = await recordUserNumberCountryInTransaction(tx, { userId: input.userId, requestCountry });
  const country = await recordBusinessNumberCountryInTransaction(tx, { userId: input.userId, businessId: input.businessId, country: businessCountry ?? requestCountry });
  const sightings = await numberCountrySightingsInTransaction(tx, input);
  const trialRefused = !country || !input.trialCountries.includes(country) || sightings.some((sighted) => sighted !== country);
  if (!requestCountry) return { country, personCountry, requestCountry: null, refusal: "number_country_unknown", trialRefused: true };
  return { country, personCountry, requestCountry, refusal: personCountry === requestCountry ? null : "number_country_mismatch", trialRefused };
}

/** What a dashboard number request needs to know about the country: whether the business is on the cloud, whether it belongs to a partner, and its sighting when its numbers are locked to one. */
export type DashboardNumberCountry = { cloud: boolean; partnerBusiness?: boolean; sighting: NumberCountrySighting | null };

/**
 * sightNumberCountryInTransaction for a dashboard request, in a transaction
 * of its own, so a search or claim that then refuses keeps the sighting. The
 * sighting is null when the person's numbers aren't locked to a country: a
 * partner member setting up a business, or a self-hosted install.
 */
export async function sightDashboardNumberCountry(context: DomainContext, input: { userId: string; businessId: string; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined; trialCountries: readonly string[] }): Promise<DashboardNumberCountry> {
  return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => {
    const access = await requireBusinessMembership(tx, input);
    const business = (await tx.select({ deploymentMode: businesses.deploymentMode, partnerId: businesses.partnerId }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
    const cloud = business?.deploymentMode === "cloud";
    const partnerBusiness = Boolean(business?.partnerId);
    if (!numberCountryLocked({ deploymentMode: business?.deploymentMode, partnerMember: access.via === "partner" })) return { cloud, partnerBusiness, sighting: null };
    return { cloud, partnerBusiness, sighting: await sightNumberCountryInTransaction(tx, input) };
  });
}
