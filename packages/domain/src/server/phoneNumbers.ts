import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { and, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";

import { agentOfRow, agents, businesses, defaultAgentIdOf, enqueueOutbox, numberTrials, onboardingNumberClaimEvents, phoneNumbers, users, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { isCarrierId, type CarrierId } from "@lobbystack/providers/telephony/types";

import { requireBusinessAdmin } from "../authz";
import type { DomainContext } from "./context";
import { loadEntitlement } from "./entitlement";
import { activateNumberTrialInTransaction, enqueueNumberRouting, failNumberTrialInTransaction, isNumberCountry, keepBusinessNumbersInTransaction, numberTrialMarkKeysInTransaction, trialCountries, trialDeviceUsedInTransaction, trialEmailInTransaction, numberCountryLocked, trialNumberPaidForInTransaction, trialVerifiedPhone, verifiedPhone, type NumberCountry } from "./numberTrials";
import { isPastNumberStage, LEGACY_PHONE_STAGES, normalizeInterfaceLocale, soldNumberKind } from "@lobbystack/shared";
import { normalizeOnboardingStage, NUMBER_CLAIM_STAGES, numberRequired } from "./onboarding";
import { loadPartnerNumberStanding, newPartnerNumberRefusal, numberCountsForPartnerInTransaction, partnerKeyNumberRefusal, partnerReplacementRefusal, partnerTrialOffered, recordPartnerNumberCostInTransaction, unclaimedPartnerDemoInTransaction } from "./partnerNumbers";
import { resolveBusinessNumberMarket, type BusinessNumberMarket } from "./phoneNumberMarket";
import { browserNumberCountry, hostTrialCountryRefusal, isDisposableTrialIdentity, isRestrictedNumberRequest, trialCountryMatches, trialNumberCountryForIp } from "./trialEligibility";
import { postBusinessNotificationInTransaction, resolveBusinessNotificationsInTransaction } from "./businessNotifications";
import { recordProductEventBestEffort, recordProductEventInTransaction } from "./productEvents";
import { getPostHogDistinctIdForBusinessSystem, getPostHogDistinctIdForUser } from "@lobbystack/telemetry";
import { sightDashboardNumberCountry, type NumberCountrySighting } from "./numberCountrySighting";
import { releaseRegistrationClaimInTransaction, startRegisteredNumberChargeInTransaction } from "./registeredNumberCharges";
import { neutralRefusal, publicRefusalCode } from "./publicRefusals";
import { appBaseUrl } from "./appBaseUrl";
import { greetingName } from "./emailGreeting";
import { updateSetupGuideSkippedStepsInTransaction } from "./setupGuideSkippedSteps";

export type NumberSelection = {
  countryCode: NumberCountry;
  kind: "local" | "mobile" | "toll_free";
  areaCode?: string;
  city?: string;
  regionCode?: string;
  postalCode?: string;
  // Set on the offer the owner claims, and stored with the claim.
  sms?: boolean;
  trial?: boolean;
  verifiedPhone?: string;
  /** The carrier that sells the number, so the worker buys it there. */
  carrier?: CarrierId;
  /** The dashboard offered the number only in the country of the browser's time zone, so the claim has to come from there too. */
  countryLocked?: boolean;
  /** An extra number's monthly price in US cents, signed so the operator pays what they saw. Absent on a plan with no number limit. */
  monthlyPriceCents?: number;
};
export type NumberInventoryProvider = { listAvailablePhoneNumbers(input: NumberSelection & { limit: number }): Promise<Array<{ phoneE164: string; locality?: string; region?: string; countryCode: string; capabilities: { sms: boolean; voice: boolean }; carrier?: CarrierId }>> };
export type NumberClaimPurpose = "onboarding" | "replacement" | "extra";
/** A searched number, signed for one business and one person, or for a partner's platform key as `platform:<id>` in `userId`, so a claim can trust it. */
export type NumberOffer = { v: 1; purpose: NumberClaimPurpose; businessId: string; userId: string; e164: string; countryCode: string; kind: NumberSelection["kind"]; capabilities: { sms: boolean; voice: true }; selection: NumberSelection; exp: number; /** Set on the offers the dashboard signs, which the API won't claim as a trial. */ via?: "dashboard" };
type Offer = NumberOffer;

const offerLifetimeMs = 5 * 60_000;

function encode(value: unknown): string { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function sign(encoded: string, secret: string): string { return createHmac("sha256", secret).update(encoded).digest("base64url"); }
function issueOffer(payload: Offer, secret: string): string { const encoded = encode(payload); return `${encoded}.${sign(encoded, secret)}`; }
function numberClaimError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}
/** Reads a signed offer. Throws number_offer_invalid or number_offer_expired. */
export function readNumberOffer(token: string, secret: string): NumberOffer {
  const invalid = () => numberClaimError(400, "number_offer_invalid", "Invalid number claim token.");
  const [encoded, signature, extra] = token.split("."); if (!encoded || !signature || extra) throw invalid();
  const expected = Buffer.from(sign(encoded, secret)); const actual = Buffer.from(signature); if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid();
  const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Offer;
  // Hosted businesses text from LobbyStack's shared number, so a number only has to take calls.
  if (payload.v !== 1 || !["onboarding", "replacement", "extra"].includes(payload.purpose) || !/^\+[1-9]\d{7,14}$/.test(payload.e164) || !payload.capabilities.voice) throw invalid();
  if (payload.exp < Date.now()) throw numberClaimError(409, "number_offer_expired", "This number offer expired. Search again and pick a number.");
  return payload;
}

// The reasons app.reserve_onboarding_number_claim and
// app.reserve_replacement_number_claim raise for an expected refusal.
const claimRefusals: Record<string, [status: number, message: string]> = {
  number_claim_in_progress: [409, "We're still setting up a number for this workspace. Wait for it to finish."],
  invalid_onboarding_stage: [409, "Business number selection is not available at this onboarding stage."],
  business_number_exists: [409, "This workspace already has a phone number."],
  dedicated_number_requires_paid_plan: [409, "A paid plan is required for a dedicated business number."],
  replacement_already_used: [409, "This workspace has already used its number replacement."],
  replacement_already_reserved: [409, "We're still setting up your replacement number. Wait for it to finish."],
  active_number_required: [409, "An active phone number is required before choosing a replacement."],
  replacement_number_must_differ: [409, "Pick a number other than your current one."],
  number_claim_rate_limited: [429, "You've tried to claim too many numbers this hour. Try again later."],
  daily_claim_quota_reached: [429, "You've reached today's limit for new numbers. Try again tomorrow."],
  monthly_claim_quota_reached: [429, "You've reached the 30-day limit for new numbers. Try again later."],
  // app.reserve_trial_number_claim. Its other reasons, and the dashboard's
  // checks of the request's country (trialEligibility.ts) and of the number's
  // country (sightedNumberCountry), are neutral refusals (publicRefusals.ts).
  phone_verification_required: [409, "Verify your mobile number before you choose a trial number."],
  email_verification_required: [409, "Verify your email address before you choose a trial number."],
  trial_not_needed: [409, "Your plan already includes a number. Search again to pick one."],
  // The partner check on onboarding_number_claim_events (migrations 0147 and 0154), which also counts the daily and 30-day quotas above across a partner's businesses.
  partner_numbers_unavailable: [409, "Phone numbers aren't available for this business yet."],
  partner_number_limit_reached: [409, "This business's partner needs a paid tier for more phone numbers."],
  partner_trial_used: [409, "This business's partner already used its free trial number. A paid tier includes numbers."],
  // app.reserve_extra_number_claim (migration 0216)
  extra_numbers_unavailable: [409, "This workspace can't buy extra numbers."],
  agent_not_found: [404, "Agent not found."],
  business_number_required: [409, "Get this workspace's first number before you buy another."],
  extra_number_price_changed: [409, "The price of this number changed. Search again to see the new price."],
  // Migration 0217: extra numbers bill through their own monthly subscription.
  extra_numbers_subscription_required: [409, "Get the extra phone numbers add-on before you buy one."],
};

/**
 * The refusal the dashboard shows for a claim check's reason. A trial or
 * country reason becomes its neutral refusal, which keeps the reason only for
 * logs and telemetry.
 */
export function refused(reason: string): Error {
  if (publicRefusalCode(reason)) return neutralRefusal(reason);
  const [status, text] = claimRefusals[reason]!;
  return numberClaimError(status, reason, text);
}

/**
 * Refuses a dashboard request from a sanctioned network, or, for a business on
 * the hosted cloud, from a browser whose time zone is in a blocked country,
 * with number_country_restricted, on any plan (isRestrictedNumberRequest):
 * every number search and claim the dashboard makes, and the number step's way
 * on without a number, go by it. The API has no person's network or browser,
 * so it passes neither.
 */
export function assertNumberCountryAllowed(ipCountry: string | null | undefined, browserTimezone: string | null | undefined, cloud: boolean): void {
  if (isRestrictedNumberRequest({ ipCountry, browserTimezone, cloud })) throw refused("number_country_restricted");
}

/** number_country_mismatch, with the two countries for telemetry. Neither reaches the response. */
function countryMismatch(firstCountry: string, requestCountry: string | null): Error {
  return Object.assign(refused("number_country_mismatch"), { [COUNTRY_MISMATCH]: { firstCountry, requestCountry } });
}
const COUNTRY_MISMATCH = Symbol("numberCountryMismatch");

/**
 * The one country a locked dashboard request may get a number in: the
 * workspace's first-sighted country (sightNumberCountryInTransaction). Throws
 * number_country_unknown without a zone that names a country,
 * number_country_mismatch when the request's zone is in another country than
 * the account's first sighting, and unsupported_country where we sell no
 * numbers.
 */
export function sightedNumberCountry(sighting: NumberCountrySighting): NumberCountry {
  if (sighting.refusal === "number_country_unknown" || !sighting.country) throw refused("number_country_unknown");
  if (sighting.refusal === "number_country_mismatch") throw countryMismatch(sighting.personCountry ?? sighting.country, sighting.requestCountry);
  if (!isNumberCountry(sighting.country)) throw numberClaimError(400, "unsupported_country", "Phone numbers aren't available in this country yet.");
  return sighting.country;
}

/**
 * Refuses the claim of an offer the dashboard locked to a country
 * (NumberSelection.countryLocked) from a browser whose time zone names
 * another, for a person whose numbers are no longer locked to the workspace's
 * country, such as one who became a partner member since the search.
 */
export function assertOfferInLockedCountry(offer: NumberOffer, browserTimezone: string | null | undefined): void {
  if (offer.selection.countryLocked !== true) return;
  const country = browserNumberCountry(browserTimezone);
  if (!country) throw refused("number_country_unknown");
  const offered = offer.selection.countryCode.toUpperCase();
  if (offered !== country) throw countryMismatch(offered, country);
}

/**
 * The claim's checks of the country. For a person whose numbers are locked:
 * the request's time zone has to be in the account's first-sighted country,
 * the offer in the workspace's, and a trial offer needs sightings that allow a
 * trial. Otherwise, the offer's own lock (assertOfferInLockedCountry). A
 * signed offer comes from a search that checked the same, so this holds even
 * if a signing secret leaked.
 */
export function assertClaimInSightedCountry(offer: NumberOffer, sighting: NumberCountrySighting | null, browserTimezone: string | null | undefined): void {
  if (!sighting) {
    assertOfferInLockedCountry(offer, browserTimezone);
    return;
  }
  const country = sightedNumberCountry(sighting);
  if (offer.selection.countryCode.toUpperCase() !== country) throw countryMismatch(country, offer.selection.countryCode.toUpperCase());
  if (offer.selection.trial === true && sighting.trialRefused) throw refused("trial_not_available");
}

/**
 * Reports a search or claim refused because the request's time zone is in
 * another country than the account's first sighting, then lets the refusal
 * through. Telemetry never fails the request.
 */
export async function reportNumberCountryMismatch(context: DomainContext, input: { userId: string; businessId: string; operation: "search" | "claim" }, error: unknown): Promise<void> {
  const countries = error && typeof error === "object" ? (error as { [COUNTRY_MISMATCH]?: { firstCountry: string; requestCountry: string | null } })[COUNTRY_MISMATCH] : undefined;
  if (!countries) return;
  await recordProductEventBestEffort(context, { name: "billing.number_country_mismatch", businessId: input.businessId, distinctId: getPostHogDistinctIdForUser(input.userId), properties: { operation: input.operation, firstCountry: countries.firstCountry, requestCountry: countries.requestCountry ?? "unknown" } });
}

/** Runs a dashboard number search or claim, reporting a refusal for a time zone in another country than the first sighting. */
export async function reportingCountryMismatch<T>(context: DomainContext, input: { userId: string; businessId: string; operation: "search" | "claim" }, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    await reportNumberCountryMismatch(context, input, error);
    throw error;
  }
}

// Drizzle wraps the PostgreSQL error, and its message lists the query
// parameters. Return only the raised reason.
export function claimRefusal(error: unknown): Error | undefined {
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 4; current = (current as { cause?: unknown }).cause, depth += 1) {
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string" && (Object.hasOwn(claimRefusals, message) || publicRefusalCode(message))) return refused(message);
  }
  return undefined;
}

/** verifiedPhone for a worker transaction, which can't read users' phones. */
async function apiVerifiedPhone(tx: DatabaseTransaction, input: { userId: string; businessId: string }): Promise<{ phone: string; countryCode: string } | null> {
  const row = (await tx.execute<{ phone: string; country_code: string }>(sql`select phone, country_code from app.resolve_api_verified_phone(${input.businessId}::uuid, ${input.userId}::uuid)`)).rows[0];
  return row ? { phone: row.phone, countryCode: row.country_code.toUpperCase() } : null;
}

/** What a business may pick a number for now, and where to search. */
export type NumberEligibility = { market: BusinessNumberMarket; trial: { verifiedPhone: string } | undefined; countryFixed: boolean; smsRequired: boolean; /** Offers carry NumberSelection.countryLocked. */ countryLocked?: boolean };

/**
 * Checks that the business may pick a number for this purpose now, as the
 * person picking: the onboarding stage, the one replacement, and the paid-plan
 * rule, under which a cloud business without a live entitlement gets a free
 * trial number during onboarding. A dashboard trial starts with a verified
 * email and a mobile verified by text, which the carrier's lookup called a
 * mobile, and its number is in that mobile's country, which has to be the one
 * the request comes from when the deployment trusts one. A
 * request from a sanctioned country gets no number at all. The API has no
 * person's network, browser or device, so it offers no trial: a free
 * business's key gets the paid-plan refusal. Throws the claim refusals the
 * dashboard shows. The API runs in a worker transaction and
 * skips the onboarding stage order.
 */
export async function numberEligibilityInTransaction(tx: DatabaseTransaction, input: { businessId: string; purpose: NumberClaimPurpose; selection?: Partial<NumberSelection> | undefined; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined; partnerMember?: boolean | undefined; /** The dashboard's sighting (sightDashboardNumberCountry), which a locked search needs. */ countrySighting?: NumberCountrySighting | null | undefined } & ({ userId: string; via: "dashboard" | "api" } | { userId: null; via: "api" })): Promise<NumberEligibility> {
  const { purpose } = input;
  const business = (await tx.select({ stage: businesses.onboardingStage, timezone: businesses.timezone, deploymentMode: businesses.deploymentMode, replacementUsedAt: businesses.phoneNumberReplacementUsedAt, websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
  const entitlement = await loadEntitlement(tx, input.businessId);
  if (!business) throw numberClaimError(404, "not_found", "Workspace not found.");
  if (input.via === "dashboard") assertNumberCountryAllowed(input.ipCountry, input.browserTimezone, business.deploymentMode === "cloud");
  // The dashboard offers a cloud business's team numbers only in the
  // workspace's first-sighted country (numberCountryLocked), and only to a
  // request from the account's own first-sighted country, so a later time zone
  // in another country gets no number, and sightings that disagree get no
  // trial.
  const locked = input.via === "dashboard" && numberCountryLocked({ deploymentMode: business.deploymentMode, partnerMember: input.partnerMember === true });
  const sighting = locked ? input.countrySighting : null;
  if (locked && !sighting) throw new Error("A locked dashboard number search needs the request's country sighting.");
  const lockedCountry = sighting ? sightedNumberCountry(sighting) : null;
  const sightingsRefuseTrial = Boolean(sighting?.trialRefused);
  // While the deployment bills tiers, a partner's tier sets how many numbers
  // its businesses hold between them. A paid tier pays for each one past those
  // it includes, and Free gets none past them, apart from the partner's one
  // trial number, which the dashboard offers on the cloud. Without tier
  // billing, the cloud buys a partner's business no new number. The claim
  // checks the same, under the partner's lock.
  let partnerTrial = false;
  // A partner's platform key has no person behind it, so without a user this
  // is a key's search: it needs a paid tier, even to replace a number.
  if (input.userId === null) {
    if (!entitlement.poolPartnerId) throw refused("partner_numbers_unavailable");
    const refusal = partnerKeyNumberRefusal(await loadPartnerNumberStanding(tx, entitlement.poolPartnerId), business.deploymentMode);
    if (refusal) throw refused(refusal);
  }
  if (entitlement.poolPartnerId && purpose === "onboarding") {
    const standing = await loadPartnerNumberStanding(tx, entitlement.poolPartnerId);
    partnerTrial = input.via === "dashboard" && partnerTrialOffered(standing, business.deploymentMode);
    const refusal = newPartnerNumberRefusal(standing, business.deploymentMode);
    if (refusal && !partnerTrial) throw refused(refusal);
  }
  const onboardingStage = normalizeOnboardingStage(business.stage);
  if (input.via === "dashboard" && purpose === "onboarding" && !NUMBER_CLAIM_STAGES.includes(onboardingStage)) throw refused("invalid_onboarding_stage");
  if (purpose === "replacement") {
    if (business.replacementUsedAt) throw refused("replacement_already_used");
    const active = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), isNull(phoneNumbers.reclaimScheduledAt))).limit(1);
    if (!active.length) throw refused("active_number_required");
    // Checked after the active number, so a running trial's number keeps that refusal. The claim check in migration 0179 refuses the same.
    const refusal = entitlement.poolPartnerId ? partnerReplacementRefusal(await loadPartnerNumberStanding(tx, entitlement.poolPartnerId)) : null;
    if (refusal) throw refused(refusal);
  }
  // The host's free trial during onboarding, for a cloud business without a
  // live plan or a partner. Its mobile has to be one the lookup called a mobile.
  const hostTrial = !partnerTrial && business.deploymentMode === "cloud" && !entitlement.live && !entitlement.poolPartnerId && purpose === "onboarding";
  const verified = input.userId === null ? null : input.via === "api" ? await apiVerifiedPhone(tx, { userId: input.userId, businessId: input.businessId }) : hostTrial ? await trialVerifiedPhone(tx, { userId: input.userId, businessId: input.businessId }) : await verifiedPhone(tx, { userId: input.userId, businessId: input.businessId });
  // The country the dashboard's request comes from, or null when the
  // deployment doesn't trust one (it passes none) or Cloudflare couldn't place
  // the person (XX, T1). Without one, the trial rules stay as they were. The
  // API has no person's network, so it has none either.
  const ipCountry = input.via === "dashboard" ? input.ipCountry : null;
  const trialCountryList = trialCountries() as string[];
  // A free trial number is in the country the person is in (the US for a US
  // territory). A trial's search needs a verified mobile, whose country
  // decides; the request's country only fills in for a search that refuses.
  const ipNumberCountry = trialNumberCountryForIp(ipCountry);
  const ipTrialCountry = hostTrial && !verified && ipNumberCountry && trialCountryList.includes(ipNumberCountry) ? ipNumberCountry : null;
  // A verified phone's country decides the number's country. Without one, the
  // search's own selection does, and the market's time zone only suggests it.
  const requested = (lockedCountry ?? verified?.countryCode ?? ipTrialCountry ?? input.selection?.countryCode)?.trim().toUpperCase();
  if (requested && !isNumberCountry(requested)) throw numberClaimError(400, "unsupported_country", "Phone numbers aren't available in this country yet.");
  const market = resolveBusinessNumberMarket({ selection: requested ? { ...input.selection, countryCode: requested } : input.selection, timezone: business.timezone });
  let trial: { verifiedPhone: string } | undefined;
  if (partnerTrial) {
    // The partner's trial runs by the host's trial rules: a live business,
    // the verified mobile of the person claiming, in a trial country, once.
    // A business paused with its partner's other businesses isn't live, and
    // a demo nobody claimed would spend the partner's one trial and expire.
    if (!entitlement.live || await unclaimedPartnerDemoInTransaction(tx, input.businessId)) throw refused("partner_numbers_unavailable");
    if (sightingsRefuseTrial) throw refused("trial_not_available");
    // A trial belongs to a person with a verified, non-disposable email, for a business whose website isn't a disposable inbox service.
    if (input.userId === null) throw refused("phone_verification_required");
    const trialEmail = await trialEmailInTransaction(tx, input.userId);
    if (!trialEmail?.emailVerified) throw refused("email_verification_required");
    if (isDisposableTrialIdentity({ email: trialEmail.email, websiteUrl: business.websiteUrl })) throw refused("trial_not_available");
    if (!verified) throw refused("phone_verification_required");
    if (!trialCountryList.includes(verified.countryCode)) throw refused("partner_number_limit_reached");
    // The business's own team gets its trial number where it is, which has to be a trial country.
    if (lockedCountry && !trialCountryList.includes(lockedCountry)) throw refused("partner_number_limit_reached");
    const used = await tx.select({ id: numberTrials.id }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), ne(numberTrials.status, "failed"))).limit(1);
    if (used.length) throw refused("trial_already_used");
    // Every trial is once per device in 30 days.
    if (await trialDeviceUsedInTransaction(tx, { userId: input.userId, businessId: input.businessId, deviceHash: input.deviceHash })) throw refused("trial_device_limited");
    trial = { verifiedPhone: verified.phone };
  } else if (business.deploymentMode === "cloud" && !entitlement.live) {
    // A partner's business that isn't live, such as one whose package isn't
    // paid, pays its partner, so the host's plans and free trial aren't for it.
    if (entitlement.poolPartnerId) throw refused("partner_numbers_unavailable");
    // Without a paid plan, a number is a free trial during onboarding.
    if (purpose !== "onboarding") throw refused("dedicated_number_requires_paid_plan");
    // Only the dashboard offers it, since only the dashboard has the person's
    // network, browser and device to check. An API key buys numbers on a paid plan.
    if (input.via === "api") throw refused("dedicated_number_requires_paid_plan");
    // The account's, the workspace's and the device's first sightings have to agree, in a trial country.
    if (sightingsRefuseTrial) throw refused("trial_not_available");
    const trialEmail = await trialEmailInTransaction(tx, input.userId);
    if (!trialEmail?.emailVerified) throw refused("email_verification_required");
    if (isDisposableTrialIdentity({ email: trialEmail.email, websiteUrl: business.websiteUrl })) throw refused("trial_not_available");
    const used = await tx.select({ id: numberTrials.id }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), ne(numberTrials.status, "failed"))).limit(1);
    if (used.length) throw refused("trial_already_used");
    // Someone in a country without trial numbers gets the plans before the
    // phone step, as onboardingNumberTrialOutlookInTransaction says.
    if (!verified) {
      const countryRefusal = hostTrialCountryRefusal({ ipCountry, verifiedCountry: null, trialCountries: trialCountryList });
      if (countryRefusal) throw refused(countryRefusal);
      // trialNeedsPhoneVerification: every trial does.
      throw refused("phone_verification_required");
    }
    // The number follows the mobile's country, which has to be a trial country
    // and the one the person is in.
    if (!trialCountryList.includes(verified.countryCode)) throw refused("dedicated_number_requires_paid_plan");
    const countryRefusal = hostTrialCountryRefusal({ ipCountry, verifiedCountry: verified.countryCode, trialCountries: trialCountryList });
    if (countryRefusal) throw refused(countryRefusal);
    if (lockedCountry && lockedCountry !== verified.countryCode) throw refused("trial_country_mismatch");
    // Every trial is once per device in 30 days.
    if (await trialDeviceUsedInTransaction(tx, { userId: input.userId, businessId: input.businessId, deviceHash: input.deviceHash })) throw refused("trial_device_limited");
    trial = { verifiedPhone: verified.phone };
  }
  // Hosted businesses text from the shared sender; a self-hosted one texts from this number.
  return { market, trial, countryFixed: Boolean(lockedCountry ?? verified ?? ipTrialCountry), smsRequired: business.deploymentMode !== "cloud", ...(lockedCountry ? { countryLocked: true } : {}) };
}

/** Searches the provider where the business may pick a number and signs an offer for each, for this person and business only. */
export async function offerBusinessNumbers(input: { userId: string; businessId: string; purpose: NumberClaimPurpose; eligibility: NumberEligibility; selection?: Partial<NumberSelection> | undefined; limit?: number | undefined; claimTokenSecret: string; monthlyPriceCents?: number | undefined; via?: "dashboard" | undefined }, provider: NumberInventoryProvider) {
  const { market, trial, smsRequired, countryLocked } = input.eligibility;
  const countryCode = market.countryCode;
  if (!isNumberCountry(countryCode)) throw numberClaimError(400, "unsupported_country", "Phone numbers aren't available in this country yet.");
  // LobbyStack's UK and Australian registrations cover mobile numbers; local
  // numbers there need a local address we don't have.
  const kind: NumberSelection["kind"] = soldNumberKind(countryCode, input.selection?.kind);
  const selection: NumberSelection = { countryCode, kind, ...(input.selection?.areaCode ? { areaCode: input.selection.areaCode.replace(/\D/g, "") } : {}), ...(input.selection?.city ? { city: input.selection.city.trim() } : {}), ...(input.selection?.regionCode ? { regionCode: input.selection.regionCode.trim() } : {}), ...(input.selection?.postalCode ? { postalCode: input.selection.postalCode.trim() } : {}) };
  const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 10)));
  const exp = Date.now() + offerLifetimeMs;
  return (await provider.listAvailablePhoneNumbers({ ...selection, limit, ...(smsRequired ? { sms: true } : {}) })).filter(number => number.capabilities.voice && (!smsRequired || number.capabilities.sms)).slice(0, limit).map(({ carrier, ...number }) => {
    const offered: NumberSelection = { ...selection, sms: number.capabilities.sms, ...(input.monthlyPriceCents !== undefined ? { monthlyPriceCents: input.monthlyPriceCents } : {}), ...(trial ? { trial: true, verifiedPhone: trial.verifiedPhone } : {}), ...(carrier ? { carrier } : {}), ...(countryLocked ? { countryLocked: true } : {}) };
    return { ...number, kind, trial: Boolean(trial), claimToken: issueOffer({ v: 1, purpose: input.purpose, businessId: input.businessId, userId: input.userId, e164: number.phoneE164, countryCode: number.countryCode, kind, capabilities: { sms: number.capabilities.sms, voice: true }, selection: offered, exp, ...(input.via ? { via: input.via } : {}) }, input.claimTokenSecret), expiresAt: new Date(exp) };
  });
}

export async function searchBusinessNumberInventory(context: DomainContext, input: { userId: string; businessId: string; purpose?: NumberClaimPurpose; selection?: Partial<NumberSelection>; limit?: number; claimTokenSecret: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }, provider: NumberInventoryProvider) {
  const purpose = input.purpose ?? "onboarding";
  // Recorded and committed first, so a search refused below still counts.
  const { sighting: countrySighting } = await sightDashboardNumberCountry(context, { ...input, trialCountries: trialCountries() });
  const eligibility = await reportingCountryMismatch(context, { ...input, operation: "search" }, async () => await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    const access = await requireBusinessAdmin(tx, input);
    return await numberEligibilityInTransaction(tx, { userId: input.userId, businessId: input.businessId, purpose, selection: input.selection, via: "dashboard", ipCountry: input.ipCountry, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash, partnerMember: access.via === "partner", countrySighting });
  }));
  const numbers = (await offerBusinessNumbers({ userId: input.userId, businessId: input.businessId, purpose, eligibility, selection: input.selection, limit: input.limit, claimTokenSecret: input.claimTokenSecret, via: "dashboard" }, provider))
    .map(({ kind: _kind, trial: _trial, expiresAt: _expiresAt, ...number }) => number);
  // countryFixed: the browser's time zone, the verified phone or, for a trial, the request's country picked the country, so the chooser shouldn't offer others.
  return { market: eligibility.market, numbers, trial: Boolean(eligibility.trial), countryFixed: eligibility.countryFixed };
}

/** What ordering a number by city needs from the carrier side. The dashboard builds it from the telephony registry. */
export type AssignedNumberProvider = {
  assignsOnOrder(countryCode: string): boolean;
  /** The cities the carrier takes an order in, by its own names for them. */
  listCities(input: { countryCode: string; kind: NumberSelection["kind"] }): Promise<string[]>;
  /** Live numbers the account already holds in the city, which may be ones no business uses. */
  listReusable(input: { countryCode: string; kind: NumberSelection["kind"]; city: string }): Promise<Array<{ carrier: CarrierId; providerPhoneId: string; e164: string }>>;
  /** Readies a number from listReusable to give to a business. */
  take(input: { carrier: CarrierId; providerPhoneId: string }): Promise<void>;
  order(input: { countryCode: string; kind: NumberSelection["kind"]; city: string; label: string }): Promise<{ carrier: CarrierId; providerPhoneId: string; e164: string }>;
  release(input: { carrier: CarrierId; providerPhoneId: string }): Promise<void>;
};

/** A number given out by city: one the carrier assigned to an order, or one the account already held. */
export type AssignedNumber = { carrier: CarrierId; providerPhoneId: string; e164: string };

/** What the request asked for and where it came from, for the checks a dashboard claim runs. */
type CityOrderRequest = { userId: string; businessId: string; selection: Partial<NumberSelection>; claimTokenSecret: string; idempotencyKey: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined };

/** The number a claim's checks run with before the real one is known. Country code 999 is unassigned, so no carrier sells it, and no claim keeps it. */
export const STAND_IN_E164 = "+99900000000";

/** The most numbers the deployment orders from the carrier by city in a day, from NUMBER_ORDERS_PER_DAY. Held numbers given out again don't count. */
export function numberOrdersPerDay(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.NUMBER_ORDERS_PER_DAY?.trim() || 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : 10;
}

class StandInChecked extends Error {}

/**
 * The checks that run before a city order, in the claim's transaction: the country's numbers are ordered by city, the
 * city is one the carrier lists, and the business's numbers don't count against a partner's tier, whose cost the
 * worker records in US dollars while some carriers price numbers in euros. Returns the city as the carrier writes it.
 */
export async function checkCityOrder(tx: DatabaseTransaction, input: { businessId: string; countryCode: string; kind: NumberSelection["kind"]; city: string | undefined }, provider: AssignedNumberProvider): Promise<string> {
  if (!isNumberCountry(input.countryCode) || !provider.assignsOnOrder(input.countryCode)) throw numberClaimError(400, "city_order_unsupported", "Numbers in this country are picked from a list, not ordered by city.");
  const wanted = input.city?.trim();
  if (!wanted) throw numberClaimError(400, "city_required", "Choose a city for the number.");
  const city = (await provider.listCities({ countryCode: input.countryCode, kind: input.kind })).find((listed) => listed === wanted);
  if (!city) throw numberClaimError(400, "city_unknown", "Choose one of the listed cities.");
  if (await numberCountsForPartnerInTransaction(tx, input.businessId)) {
    console.warn(JSON.stringify({ event: "numbers.city_order_refused", reason: "partner_cost_unpriced", businessId: input.businessId, country: input.countryCode }));
    throw neutralRefusal("number_country_unavailable");
  }
  return city;
}

/**
 * Gives a number in a city, for a country whose carrier names the number only when it takes the order, such as
 * Zadarma's Serbian landlines. An order is charged at once and can't be undone, so everything runs in one
 * transaction that holds the business's claim lock, the one the claim functions take:
 *
 * 1. The same idempotency key returns the claim it made, and orders nothing again.
 * 2. `checks` runs the request's own checks, such as the city.
 * 3. `claim` runs every claim check and quota for a stand-in number, inside a savepoint it rolls back.
 * 4. The deployment's city-order lock is taken, so city orders run one at a time from here until they commit, and
 *    two businesses can't pick the same held number. A live number the account already holds in the city, which no
 *    business has as a number or as a claim in flight, is given out first, since buying another would cost money for
 *    nothing. Otherwise the deployment's daily cap on numbers ordered by city is checked, and the number is ordered.
 * 5. `claim` reserves the real number and queues its purchase, and the transaction commits.
 *
 * A second request for the business waits on the business's lock, then finds the first one's claim in flight. A
 * claim refused in step 5 despite step 3 releases the number, which ends its renewal. The carrier's requests have a
 * timeout, so one that hangs doesn't hold the city-order lock with it.
 */
export async function orderAssignedNumberClaim(context: DomainContext, input: { userId: string; businessId: string; idempotencyKey: string; countryCode: string; kind: NumberSelection["kind"] }, provider: AssignedNumberProvider, steps: { checks: (tx: DatabaseTransaction) => Promise<string>; claim: (tx: DatabaseTransaction, number: AssignedNumber, city: string) => Promise<string> }): Promise<string> {
  let given: AssignedNumber | undefined;
  const release = async (number: AssignedNumber) => {
    await provider.release(number).catch((error: unknown) => console.error(JSON.stringify({ event: "numbers.city_order_release_failed", carrier: number.carrier, businessId: input.businessId, message: error instanceof Error ? error.message : String(error) })));
  };
  try {
    return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => {
      await requireBusinessAdmin(tx, input);
      await lockBusinessNumberClaims(tx, input.businessId);
      const [earlier] = await tx.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.idempotencyKey, input.idempotencyKey))).limit(1);
      if (earlier) return earlier.id;
      const city = await steps.checks(tx);
      await tx.transaction(async (savepoint) => {
        await steps.claim(savepoint, { carrier: "zadarma", providerPhoneId: "", e164: STAND_IN_E164 }, city);
        throw new StandInChecked();
      }).catch((error: unknown) => { if (!(error instanceof StandInChecked)) throw error; });
      const request = { countryCode: input.countryCode, kind: input.kind, city };
      await lockCityOrders(tx);
      let idle: AssignedNumber | undefined;
      for (const number of await provider.listReusable(request)) {
        const free = (await tx.execute<{ free: boolean }>(sql`select app.city_order_number_free(${number.e164}) as free`)).rows[0]?.free;
        if (free) { idle = number; break; }
      }
      if (idle) {
        given = idle;
        await provider.take(idle);
      } else {
        const allowed = (await tx.execute<{ allowed: boolean }>(sql`select app.reserve_number_order_slot(${numberOrdersPerDay()}::integer) as allowed`)).rows[0]?.allowed;
        if (!allowed) {
          console.warn(JSON.stringify({ event: "numbers.city_order_refused", reason: "daily_cap_reached", businessId: input.businessId, country: input.countryCode }));
          throw Object.assign(new Error("We can't set up a number right now. Please try again later."), { status: 503, code: "number_carrier_unavailable" });
        }
        given = await provider.order({ ...request, label: `LobbyStack ${input.businessId}` });
      }
      return await steps.claim(tx, given, city);
    });
  } catch (error) {
    // The number is the business's only once its claim commits. Before that, release it so it stops renewing.
    if (given) await release(given);
    throw claimRefusal(error) ?? error;
  }
}

/**
 * The claim a city order already made under this idempotency key. The wrappers look first, so a retry gets its claim
 * back even after the first order moved the business past the checks a new order runs.
 */
export async function earlierCityOrderClaim(context: DomainContext, input: { userId: string; businessId: string; idempotencyKey: string }): Promise<string | undefined> {
  return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    const [earlier] = await tx.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.idempotencyKey, input.idempotencyKey))).limit(1);
    return earlier?.id;
  });
}

/** The deployment's city-order lock, which app.reserve_number_order_slot and app.city_order_number_free take too. */
async function lockCityOrders(tx: DatabaseTransaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('number-orders-by-city', 0))`);
}

/** A provider whose only number is the one already chosen, so the usual offer code can sign it. */
export function listingOnly(number: { e164: string; carrier: CarrierId }, countryCode: string): NumberInventoryProvider {
  return { listAvailablePhoneNumbers: async () => [{ phoneE164: number.e164, countryCode, capabilities: { sms: false, voice: true }, carrier: number.carrier }] };
}

/** Eligibility for a city order, read in the order's transaction, with the country sighting cityOrderMarket recorded. */
async function cityOrderEligibility(tx: DatabaseTransaction, input: CityOrderRequest, purpose: NumberClaimPurpose, countrySighting: NumberCountrySighting | null): Promise<NumberEligibility> {
  const access = await requireBusinessAdmin(tx, input);
  return await numberEligibilityInTransaction(tx, { userId: input.userId, businessId: input.businessId, purpose, selection: input.selection, via: "dashboard", ipCountry: input.ipCountry, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash, partnerMember: access.via === "partner", countrySighting });
}

/** Signs the given number into an offer for this business and person, or refuses when the business can't use it. */
async function signCityOffer(input: CityOrderRequest, purpose: NumberClaimPurpose, eligibility: NumberEligibility, number: AssignedNumber, city: string): Promise<{ claimToken: string; offer: NumberOffer }> {
  const countryCode = eligibility.market.countryCode;
  const [signed] = await offerBusinessNumbers({ userId: input.userId, businessId: input.businessId, purpose, eligibility, selection: { countryCode, kind: soldNumberKind(countryCode, input.selection.kind), city }, limit: 1, claimTokenSecret: input.claimTokenSecret, via: "dashboard" }, listingOnly(number, countryCode));
  if (!signed) throw numberClaimError(409, "city_order_unusable", "The number that was ordered can't be used by this workspace.");
  return { claimToken: signed.claimToken, offer: readNumberOffer(signed.claimToken, input.claimTokenSecret) };
}

/**
 * The market a city order is for, read before its transaction, and the request's country sighting. The request's
 * country is checked as a claim checks it, with an offer for the stand-in number, since the real number isn't known yet.
 */
async function cityOrderMarket(context: DomainContext, input: CityOrderRequest, purpose: NumberClaimPurpose): Promise<{ market: BusinessNumberMarket; sighting: NumberCountrySighting | null }> {
  // Recorded and committed first, as a search records it.
  const { cloud, sighting } = await sightDashboardNumberCountry(context, { ...input, trialCountries: trialCountries() });
  assertNumberCountryAllowed(input.ipCountry, input.browserTimezone, cloud);
  const eligibility = await reportingCountryMismatch(context, { ...input, operation: "claim" }, async () => await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => await cityOrderEligibility(tx, input, purpose, sighting)));
  const { offer } = await signCityOffer(input, purpose, eligibility, { carrier: "zadarma", providerPhoneId: "", e164: STAND_IN_E164 }, input.selection.city?.trim() || "-");
  await reportingCountryMismatch(context, { ...input, operation: "claim" }, async () => assertClaimInSightedCountry(offer, sighting, input.browserTimezone));
  return { market: eligibility.market, sighting };
}

/** Gives a first number in a city. See orderAssignedNumberClaim. */
export async function orderOnboardingNumberClaim(context: DomainContext, input: CityOrderRequest, provider: AssignedNumberProvider): Promise<string> {
  const earlier = await earlierCityOrderClaim(context, input);
  if (earlier) return earlier;
  const { market, sighting } = await cityOrderMarket(context, input, "onboarding");
  const kind = soldNumberKind(market.countryCode, input.selection.kind);
  return await orderAssignedNumberClaim(context, { ...input, countryCode: market.countryCode, kind }, provider, {
    checks: async (tx) => await checkCityOrder(tx, { businessId: input.businessId, countryCode: market.countryCode, kind, city: input.selection.city }, provider),
    claim: async (tx, number, city) => {
      const { claimToken, offer } = await signCityOffer(input, "onboarding", await cityOrderEligibility(tx, input, "onboarding", sighting), number, city);
      return await reserveOnboardingOfferInTransaction(tx, { ...input, claimToken }, offer);
    },
  });
}

/** Gives a replacement number in a city. See orderAssignedNumberClaim. Without `phoneNumberId`, the newest number is replaced. */
export async function orderReplacementNumberClaim(context: DomainContext, input: CityOrderRequest & { phoneNumberId?: string | null | undefined }, provider: AssignedNumberProvider): Promise<string> {
  const earlier = await earlierCityOrderClaim(context, input);
  if (earlier) return earlier;
  const { market, sighting } = await cityOrderMarket(context, input, "replacement");
  const kind = soldNumberKind(market.countryCode, input.selection.kind);
  return await orderAssignedNumberClaim(context, { ...input, countryCode: market.countryCode, kind }, provider, {
    checks: async (tx) => await checkCityOrder(tx, { businessId: input.businessId, countryCode: market.countryCode, kind, city: input.selection.city }, provider),
    claim: async (tx, number, city) => {
      const { claimToken, offer } = await signCityOffer(input, "replacement", await cityOrderEligibility(tx, input, "replacement", sighting), number, city);
      return await reserveReplacementOfferInTransaction(tx, { ...input, claimToken }, offer);
    },
  });
}

/**
 * The claim's checks of the request's country, which run before the claim's transaction: the offer is this flow's,
 * the request isn't from a blocked country, and the offer is in the country the account was first sighted in.
 */
export async function checkRequestCountry(context: DomainContext, input: { userId: string; businessId: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }, offer: NumberOffer, countries: readonly string[]): Promise<void> {
  const { cloud, sighting } = await sightDashboardNumberCountry(context, { ...input, trialCountries: [...countries] });
  assertNumberCountryAllowed(input.ipCountry, input.browserTimezone, cloud);
  await reportingCountryMismatch(context, { ...input, operation: "claim" }, async () => assertClaimInSightedCountry(offer, sighting, input.browserTimezone));
}

/**
 * Reserves an onboarding offer. A trial offer carries the verified mobile it
 * needs. For the host's trial, the claimer's mobile has to still be that one,
 * verified as a mobile, in the number's country; an offer without one, such
 * as one signed before every trial needed a text, gets the phone step. The
 * request's country is checked again, since it can change between the search
 * and the claim.
 */
export async function reserveOnboardingNumberClaim(context: DomainContext, input: { userId: string; businessId: string; claimToken: string; claimTokenSecret: string; idempotencyKey: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<string> {
  const offer = readNumberOffer(input.claimToken, input.claimTokenSecret);
  if (offer.purpose !== "onboarding" || offer.businessId !== input.businessId || offer.userId !== input.userId) throw numberClaimError(400, "number_offer_invalid", "Number claim token does not belong to this onboarding flow.");
  await checkRequestCountry(context, input, offer, trialCountries());
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => await reserveOnboardingOfferInTransaction(tx, input, offer))
    .catch((error: unknown) => { throw claimRefusal(error) ?? error; });
}

/** The claim's checks and its reservation, in the caller's transaction, once checkRequestCountry passed. */
async function reserveOnboardingOfferInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; claimToken: string; idempotencyKey: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }, offer: NumberOffer): Promise<string> {
  await requireBusinessAdmin(tx, input);
  // The host's trial number is in the country the person is in, and needs
  // the claimer's mobile, verified as one, from the number's country. A
  // partner's trial keeps its own rules, which the claim function checks.
  if (offer.selection.trial === true && !(await loadEntitlement(tx, input.businessId)).poolPartnerId) {
    if (!trialCountryMatches(input.ipCountry, offer.countryCode)) throw refused("trial_country_mismatch");
    const verified = await trialVerifiedPhone(tx, input);
    if (!verified || !offer.selection.verifiedPhone || verified.phone !== offer.selection.verifiedPhone) throw refused("phone_verification_required");
    if (verified.countryCode !== offer.countryCode.toUpperCase()) throw refused("trial_country_mismatch");
  }
  const tokenHash = createHash("sha256").update(input.claimToken).digest("hex");
  const selection = JSON.stringify(offer.selection);
  // The claim function checks the stored stage. A direct business old code
  // left on the phone step goes on to the number first.
  await tx.update(businesses).set({ onboardingStage: "phone_number", updatedAt: new Date() }).where(and(eq(businesses.id, input.businessId), isNull(businesses.partnerId), inArray(businesses.onboardingStage, ["verify_phone", ...LEGACY_PHONE_STAGES])));
  // A trial's claim records the device and the browser's time zone, and refuses a device that started any trial in the last 30 days.
  // Its keyed marks come from the claimer's users row, which the claim function reads too.
  const keys = offer.selection.trial ? await numberTrialMarkKeysInTransaction(tx, input.userId) : null;
  const result = keys
    ? await tx.execute(sql`SELECT app.reserve_trial_number_claim(${input.businessId}::uuid, ${input.userId}::uuid, ${offer.e164}, ${selection}::jsonb, ${tokenHash}, ${input.idempotencyKey}, ${null}::text, ${input.deviceHash ?? null}::text, ${input.browserTimezone ?? null}::text, ${keys.version}::smallint, ${keys.userKey}::text, ${keys.phoneKey}::text) AS id`)
    : await tx.execute(sql`SELECT app.reserve_onboarding_number_claim(${input.businessId}::uuid, ${input.userId}::uuid, ${offer.e164}, ${selection}::jsonb, ${tokenHash}, ${input.idempotencyKey}) AS id`);
  const claimId = String((result.rows[0] as { id?: unknown } | undefined)?.id ?? ""); if (!claimId) throw new Error("Number claim could not be reserved.");
  await enqueueOutbox(tx, { topic: "phoneNumber.provision", businessId: input.businessId, aggregateType: "number_claim", aggregateId: claimId, dedupeKey: `phone-claim:${claimId}:provision`, payload: { claimId } });
  return claimId;
}

/**
 * Reserves a replacement offer. With `phoneNumberId`, it replaces that number,
 * which a business holding extra numbers needs; without, its newest.
 */
export async function reserveReplacementNumberClaim(context: DomainContext, input: { userId: string; businessId: string; claimToken: string; claimTokenSecret: string; idempotencyKey: string; phoneNumberId?: string | null | undefined; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<string> {
  const offer = readNumberOffer(input.claimToken, input.claimTokenSecret);
  if (offer.purpose !== "replacement" || offer.businessId !== input.businessId || offer.userId !== input.userId) throw numberClaimError(400, "number_offer_invalid", "Number claim token does not belong to this replacement flow.");
  await checkRequestCountry(context, input, offer, trialCountries());
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => await reserveReplacementOfferInTransaction(tx, input, offer))
    .catch((error: unknown) => { throw claimRefusal(error) ?? error; });
}

/** The replacement's reservation, in the caller's transaction, once checkRequestCountry passed. */
async function reserveReplacementOfferInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; claimToken: string; idempotencyKey: string; phoneNumberId?: string | null | undefined }, offer: NumberOffer): Promise<string> {
  await requireBusinessAdmin(tx, input);
  const tokenHash = createHash("sha256").update(input.claimToken).digest("hex");
  const result = input.phoneNumberId
    ? await tx.execute(sql`SELECT app.reserve_replacement_number_claim(${input.businessId}::uuid, ${input.userId}::uuid, ${offer.e164}, ${JSON.stringify(offer.selection)}::jsonb, ${tokenHash}, ${input.idempotencyKey}, ${input.phoneNumberId}::uuid) AS id`)
    : await tx.execute(sql`SELECT app.reserve_replacement_number_claim(${input.businessId}::uuid, ${input.userId}::uuid, ${offer.e164}, ${JSON.stringify(offer.selection)}::jsonb, ${tokenHash}, ${input.idempotencyKey}) AS id`);
  const claimId = String((result.rows[0] as { id?: unknown } | undefined)?.id ?? "");
  if (!claimId) throw new Error("Number replacement could not be reserved.");
  await enqueueOutbox(tx, { topic: "phoneNumber.provision", businessId: input.businessId, aggregateType: "number_claim", aggregateId: claimId, dedupeKey: `phone-claim:${claimId}:provision`, payload: { claimId } });
  return claimId;
}

/** The lock every number claim for the business takes, so claims and releases take turns. Keyed as the claim functions key it. */
export async function lockBusinessNumberClaims(tx: DatabaseTransaction, businessId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('phone-claim:' || ${businessId}::uuid::text, 0))`);
}

/**
 * Fails the business's claims that no worker will finish, by the ages the
 * claim functions apply before a new claim: a reservation not taken up within
 * 15 minutes, and provisioning with no progress for 30. The worker skips a
 * failed claim, so none is bought late. Then does what failNumberProvisioning
 * does after a failed purchase: a new number's business goes back to picking
 * one (its trial isn't used up), and a replacement frees its reservation.
 */
export async function expireAbandonedNumberClaimsInTransaction(tx: DatabaseTransaction, businessId: string): Promise<void> {
  const claims = onboardingNumberClaimEvents;
  const abandoned = or(and(eq(claims.status, "reserved"), lte(claims.reservedAt, sql`now() - interval '15 minutes'`)), and(eq(claims.status, "provisioning"), lte(claims.updatedAt, sql`now() - interval '30 minutes'`)));
  const expired: Array<{ id: string; purpose: string }> = [];
  for (const [purpose, message] of [["onboarding", "Number claim reservation expired."], ["replacement", "Number replacement reservation expired."], ["extra", "Number claim reservation expired."]] as const) {
    expired.push(...await tx.update(claims)
      .set({ status: "failed", completedAt: sql`now()`, lastError: sql`CASE WHEN ${claims.status} = 'reserved' THEN ${message}::text ELSE 'Number provisioning stalled.' END`, updatedAt: sql`now()` })
      .where(and(eq(claims.businessId, businessId), eq(claims.purpose, purpose), abandoned))
      .returning({ id: claims.id, purpose: claims.purpose }));
  }
  const onboarding = expired.filter((claim) => claim.purpose === "onboarding").map((claim) => claim.id);
  if (onboarding.length) {
    await tx.update(businesses).set({ onboardingStage: "phone_number", updatedAt: new Date() }).where(and(eq(businesses.id, businessId), eq(businesses.onboardingStage, "phone_number_claiming")));
    await tx.update(numberTrials).set({ status: "failed", updatedAt: new Date() }).where(and(eq(numberTrials.businessId, businessId), eq(numberTrials.status, "reserved"), inArray(numberTrials.claimId, onboarding)));
  }
  for (const claim of expired.filter((claim) => claim.purpose === "replacement")) {
    await tx.update(businesses).set({ phoneNumberReplacementReservedAt: null, updatedAt: new Date() }).where(and(eq(businesses.id, businessId), sql`${businesses.phoneNumberReplacementReservedAt} = (SELECT reserved_at FROM onboarding_number_claim_events WHERE id = ${claim.id}::uuid)`));
  }
}

/**
 * Reserves a number for an API caller and queues its purchase, inside the
 * caller's worker transaction, through app.reserve_api_number_claim: the
 * dashboard's claim rules, trial numbers and paid-plan rule included, without
 * the onboarding stage order. The caller has checked the offer. A platform
 * key acts for many businesses as one account, so its claim limits count the
 * business's claims; a trial is still once per person and phone.
 *
 * The dashboard's once per network in 30 days doesn't apply: integrations
 * such as Zapier, Make or a partner's backend claim for many customers from
 * the same addresses, so after one trial the rest would be refused. The
 * function gets no network hash, and the trial records none.
 */
export async function reserveApiNumberClaimInTransaction(tx: DatabaseTransaction, input: { businessId: string; userId: string; offer: NumberOffer; claimToken: string; replacingPhoneNumberId: string | null; quotaByBusiness: boolean; requestKey: string }): Promise<string> {
  const tokenHash = createHash("sha256").update(input.claimToken).digest("hex");
  let result;
  try {
    result = await tx.execute(sql`SELECT app.reserve_api_number_claim(${input.businessId}::uuid, ${input.userId}::uuid, ${input.offer.purpose}::text, ${input.replacingPhoneNumberId}::uuid, ${input.offer.e164}::text, ${JSON.stringify(input.offer.selection)}::jsonb, ${tokenHash}::text, ${input.requestKey}::text, NULL::text, ${input.quotaByBusiness}::boolean) AS id`);
  } catch (error) {
    throw claimRefusal(error) ?? error;
  }
  const claimId = String((result.rows[0] as { id?: unknown } | undefined)?.id ?? "");
  if (!claimId) throw new Error("Number claim could not be reserved.");
  await enqueueOutbox(tx, { topic: "phoneNumber.provision", businessId: input.businessId, aggregateType: "number_claim", aggregateId: claimId, dedupeKey: `phone-claim:${claimId}:provision`, payload: { claimId } });
  return claimId;
}

/**
 * Reserves a number for a partner's platform key and queues its purchase,
 * inside the caller's worker transaction, through
 * app.reserve_partner_key_number_claim: a claim with no person, which needs a
 * paid tier and never takes a trial number. The caller has checked the offer.
 */
export async function reservePartnerKeyNumberClaimInTransaction(tx: DatabaseTransaction, input: { businessId: string; platformKeyId: string; offer: NumberOffer; claimToken: string; replacingPhoneNumberId: string | null; requestKey: string }): Promise<string> {
  const tokenHash = createHash("sha256").update(input.claimToken).digest("hex");
  let result;
  try {
    result = await tx.execute(sql`SELECT app.reserve_partner_key_number_claim(${input.businessId}::uuid, ${input.platformKeyId}::uuid, ${input.offer.purpose}::text, ${input.replacingPhoneNumberId}::uuid, ${input.offer.e164}::text, ${JSON.stringify(input.offer.selection)}::jsonb, ${tokenHash}::text, ${input.requestKey}::text) AS id`);
  } catch (error) {
    throw claimRefusal(error) ?? error;
  }
  const claimId = String((result.rows[0] as { id?: unknown } | undefined)?.id ?? "");
  if (!claimId) throw new Error("Number claim could not be reserved.");
  await enqueueOutbox(tx, { topic: "phoneNumber.provision", businessId: input.businessId, aggregateType: "number_claim", aggregateId: claimId, dedupeKey: `phone-claim:${claimId}:provision`, payload: { claimId } });
  return claimId;
}

export async function getOnboardingNumberClaim(context: DomainContext, input: { userId: string; businessId: string; claimId: string }) {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => { await requireBusinessAdmin(tx, input); return (await tx.select({ id: onboardingNumberClaimEvents.id, purpose: onboardingNumberClaimEvents.purpose, status: onboardingNumberClaimEvents.status, requestedE164: onboardingNumberClaimEvents.requestedE164, phoneNumberId: onboardingNumberClaimEvents.phoneNumberId, lastError: onboardingNumberClaimEvents.lastError, providerOrderId: onboardingNumberClaimEvents.providerOrderId }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.userId, input.userId))).limit(1))[0] ?? null; });
}

const numberProvisioningLeaseMs = 10 * 60_000;

/**
 * Takes a claim for this worker to buy its number, or one whose earlier
 * attempt died holding it. `countsForPartner` says the number counts against
 * a partner's tier, so the worker reads what the host pays for it before
 * buying it.
 */
export async function claimNumberProvisioning(context: DomainContext, input: { businessId: string; claimId: string }): Promise<{ id: string; e164: string; selection: Record<string, unknown>; carrier: CarrierId; countsForPartner: boolean; reservedAt: Date; providerOrderId: string | null } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    // The signed offer names the carrier that sells the number. An offer from before carriers were recorded is Twilio's, the column's default.
    const carrier = sql`CASE WHEN ${onboardingNumberClaimEvents.selectionContext}->>'carrier' ~ '^[a-z][a-z0-9_]{1,31}$' THEN ${onboardingNumberClaimEvents.selectionContext}->>'carrier' ELSE ${onboardingNumberClaimEvents.carrier} END`;
    const claim = (await tx.update(onboardingNumberClaimEvents).set({ status: "provisioning", carrier, attemptCount: sql`${onboardingNumberClaimEvents.attemptCount} + 1`, updatedAt: new Date() }).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId), or(eq(onboardingNumberClaimEvents.status, "reserved"), and(eq(onboardingNumberClaimEvents.status, "provisioning"), lt(onboardingNumberClaimEvents.updatedAt, new Date(Date.now() - numberProvisioningLeaseMs)))))).returning({ id: onboardingNumberClaimEvents.id, e164: onboardingNumberClaimEvents.requestedE164, selection: onboardingNumberClaimEvents.selectionContext, carrier: onboardingNumberClaimEvents.carrier, reservedAt: onboardingNumberClaimEvents.reservedAt, providerOrderId: onboardingNumberClaimEvents.providerOrderId }))[0];
    if (!claim) return null;
    if (!isCarrierId(claim.carrier)) throw new Error(`Number claim ${claim.id} names an unknown carrier, ${claim.carrier}.`);
    return { ...claim, carrier: claim.carrier, countsForPartner: await numberCountsForPartnerInTransaction(tx, input.businessId) };
  });
}

/**
 * How long a claim waits on a carrier order before it fails. Telnyx can take
 * days to review a regulated country's documents. A carrier that takes longer
 * sets its own limit, as Zadarma does (`orderMaxWaitMs`).
 */
export const NUMBER_ORDER_MAX_WAIT_MS = 5 * 86_400_000;

/**
 * Keeps a claim provisioning while the carrier finishes its order, with the
 * order's id so the next attempt checks it instead of ordering again.
 * Returns when that attempt can take the claim.
 */
export async function deferNumberProvisioning(context: DomainContext, input: { businessId: string; claimId: string; providerOrderId: string }): Promise<Date> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const now = new Date();
    await tx.update(onboardingNumberClaimEvents).set({ providerOrderId: input.providerOrderId, lastError: "Waiting for the carrier to finish the number order.", updatedAt: now }).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.status, "provisioning")));
    return new Date(now.getTime() + numberProvisioningLeaseMs);
  });
}

/** When a claim another attempt holds becomes reclaimable, or null when no attempt holds it. */
export async function numberProvisioningLeaseEndsAt(context: DomainContext, input: { businessId: string; claimId: string }): Promise<Date | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ updatedAt: onboardingNumberClaimEvents.updatedAt }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.status, "provisioning"))).limit(1))[0];
    return row ? new Date(row.updatedAt.getTime() + numberProvisioningLeaseMs) : null;
  });
}

/**
 * Stores the number the worker bought for a claim. `monthlyCostCents`, what
 * the host pays for the number each month, is recorded for a number that
 * counts against a partner's tier.
 */
export async function completeNumberProvisioning(context: DomainContext, input: { businessId: string; claimId: string; carrier?: CarrierId; e164: string; providerPhoneId: string; carrierConnectionId?: string | undefined; voiceUrl: string; smsUrl?: string; monthlyCostCents?: number | undefined }): Promise<string> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    // A reclaimed row for the same number is history, so a number given out again gets a new row, not the old one.
    const existing = (await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.providerPhoneId, input.providerPhoneId), ne(phoneNumbers.status, "reclaimed"))).limit(1))[0];
    const offered = (await tx.select({ selection: onboardingNumberClaimEvents.selectionContext }).from(onboardingNumberClaimEvents).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId))).limit(1))[0]?.selection;
    // Claims from before voice-only numbers didn't record texting; those numbers all text.
    const smsEnabled = offered?.sms !== false;
    const [number] = existing ? [existing] : await tx.insert(phoneNumbers).values({ businessId: input.businessId, agentId: defaultAgentIdOf(input.businessId), e164: input.e164, providerPhoneId: input.providerPhoneId, ...(input.carrier ? { carrier: input.carrier } : {}), ...(input.carrierConnectionId ? { carrierConnectionId: input.carrierConnectionId } : {}), status: "active", voiceEnabled: true, smsEnabled, voiceWebhookStatus: "synced", voiceWebhookTargetUrl: input.voiceUrl, voiceWebhookLastSyncedAt: new Date(), ...(input.smsUrl ? { smsWebhookStatus: "synced", smsWebhookTargetUrl: input.smsUrl, smsWebhookLastSyncedAt: new Date() } : {}) }).returning({ id: phoneNumbers.id });
    if (!number) throw new Error("Provisioned number could not be persisted.");
    if (input.monthlyCostCents !== undefined) await recordPartnerNumberCostInTransaction(tx, { businessId: input.businessId, phoneNumberId: number.id, monthlyCostCents: input.monthlyCostCents });
    const claim = (await tx.update(onboardingNumberClaimEvents).set({ status: "claimed", phoneNumberId: number.id, providerPhoneId: input.providerPhoneId, purchasedAt: new Date(), completedAt: new Date(), updatedAt: new Date() }).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId), eq(onboardingNumberClaimEvents.status, "provisioning"))).returning({ purpose: onboardingNumberClaimEvents.purpose, providerOrderId: onboardingNumberClaimEvents.providerOrderId, replacingPhoneNumberId: onboardingNumberClaimEvents.replacingPhoneNumberId, selection: onboardingNumberClaimEvents.selectionContext, monthlyPriceCents: onboardingNumberClaimEvents.monthlyPriceCents }))[0];
    if (!claim) throw new Error("Number claim is no longer awaiting provisioning.");
    // Migration 0216's trigger moved an extra number to its agent and started its months, and gave a replacement its old number's agent.
    if (claim.purpose === "replacement") {
      if (!claim.replacingPhoneNumberId) throw new Error("Replacement claim has no previous phone number.");
      const retired = await tx.update(phoneNumbers).set({ reclaimScheduledAt: sql`now() + interval '30 days'`, reclaimReason: "replacement", updatedAt: new Date() }).where(and(eq(phoneNumbers.id, claim.replacingPhoneNumberId), eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), isNull(phoneNumbers.reclaimScheduledAt))).returning({ id: phoneNumbers.id });
      const business = await tx.update(businesses).set({ phoneNumberReplacementReservedAt: null, phoneNumberReplacementUsedAt: new Date(), updatedAt: new Date() }).where(and(eq(businesses.id, input.businessId), isNull(businesses.phoneNumberReplacementUsedAt), sql`${businesses.phoneNumberReplacementReservedAt} = (SELECT reserved_at FROM onboarding_number_claim_events WHERE id = ${input.claimId}::uuid)`)).returning({ id: businesses.id });
      if (!retired.length || !business.length) throw new Error("Number replacement entitlement is no longer valid.");
    } else if (claim.purpose === "extra") {
      // An extra number changes nothing about onboarding or a trial.
      await recordProductEventInTransaction(tx, { name: "billing.extra_number_bought", businessId: input.businessId, distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId), actorType: "system", properties: { countryCode: typeof claim.selection.countryCode === "string" ? claim.selection.countryCode : "unknown", charged: claim.monthlyPriceCents !== null } });
    } else {
      // A number bought under the business's own registration with the carrier.
      if (typeof claim.selection.registrationId === "string") await recordProductEventInTransaction(tx, { name: "billing.number_registration_number_bought", businessId: input.businessId, distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId), actorType: "system", properties: { countryCode: String(claim.selection.countryCode ?? "unknown"), kind: String(claim.selection.kind ?? "unknown"), carrier: input.carrier ?? "twilio", monthlyPriceCents: claim.monthlyPriceCents ?? (typeof claim.selection.monthlyPriceCents === "number" ? claim.selection.monthlyPriceCents : 0) } });
      const activated = await activateNumberTrialInTransaction(tx, { businessId: input.businessId, claimId: input.claimId, phoneNumberId: number.id });
      // A paid number bought under the business's own registration costs what the carrier charges; a trial one starts costing when the trial converts.
      if (!activated && typeof claim.selection.registrationId === "string") await startRegisteredNumberChargeInTransaction(tx, { businessId: input.businessId, phoneNumberId: number.id });
      // The owner, or for a partner's trial the partner, may have paid while we bought the number: that payment found no trial to convert, so convert it now.
      if (activated && await trialNumberPaidForInTransaction(tx, input.businessId)) await keepBusinessNumbersInTransaction(tx, { businessId: input.businessId });
      // A direct business answers the attribution question next; the plans
      // come after Meet your agent. A partner's business has no attribution
      // step, and a key can buy its number while it waits for its owner, so it
      // stays on the step it's on. A business past the number stays put too.
      await tx.update(businesses).set({ onboardingStage: sql`CASE WHEN ${businesses.onboardingStage} IN ('attribution', 'meet', 'choose_plan', 'complete') OR (${businesses.partnerId} IS NOT NULL AND ${businesses.onboardingStage} NOT IN ('phone_number', 'phone_number_claiming')) THEN ${businesses.onboardingStage} WHEN ${businesses.partnerId} IS NULL THEN 'attribution' ELSE 'meet' END`, updatedAt: new Date() }).where(eq(businesses.id, input.businessId));
    }
    // Every number starts on the agent. With staff answers first on for the agent it reaches, routing moves this one to the webhook.
    const profile = (await tx.select({ staffFirstMode: agents.staffFirstMode }).from(phoneNumbers).innerJoin(agents, agentOfRow(phoneNumbers.businessId, phoneNumbers.agentId)).where(eq(phoneNumbers.id, number.id)).limit(1))[0];
    if (profile && profile.staffFirstMode !== "never") await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: number.id, mode: "receptionist" });
    // The business has a number again.
    await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: ["number_purchase_failed", "number_released"] });
    // The owner left while the carrier finished the order, and was told they'd hear when the number answers.
    if (claim.providerOrderId) await announceNumberReadyInTransaction(tx, { businessId: input.businessId, claimId: input.claimId, phoneNumberId: number.id, e164: input.e164 });
    return number.id;
  });
}

/**
 * Tells a business its number is live after the carrier took days to activate it, such as a Zadarma order the
 * regulator checks: a bell item, and an email to each owner and admin. A number bought at once needs neither, because
 * the person who picked it watched it arrive. Each is keyed to the claim, so a retried job sends it once.
 */
export async function announceNumberReadyInTransaction(tx: DatabaseTransaction, input: { businessId: string; claimId: string; phoneNumberId: string; e164: string }): Promise<void> {
  await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_ready", key: `number_ready:${input.claimId}`, params: { number: input.e164 } });
  // The worker's own function lists the owners and admins, which row security hides from it otherwise.
  const team = (await tx.execute<{ user_id: string; email: string; name: string | null; preferred_locale: string | null; business_name: string | null }>(sql`select user_id, email, name, preferred_locale, business_name from app.business_allowance_alert_recipients(${input.businessId}::uuid)`)).rows;
  for (const person of team) {
    await enqueueOutbox(tx, {
      topic: "email.send",
      businessId: input.businessId,
      aggregateType: "phone_number",
      aggregateId: input.phoneNumberId,
      dedupeKey: `number-ready:${input.claimId}:${person.user_id}`,
      payload: {
        template: "number_ready",
        to: person.email,
        variables: { locale: normalizeInterfaceLocale(person.preferred_locale) ?? "en", firstName: greetingName(person.name, person.email), businessName: person.business_name ?? "", number: input.e164, url: `${appBaseUrl()}/agents/primary/channels/phone` },
        brand: { kind: "business", businessId: input.businessId },
        replyTo: null,
      },
    });
  }
}

export async function failNumberProvisioning(context: DomainContext, input: { businessId: string; claimId: string; unavailable: boolean }): Promise<void> {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const claim = (await tx.update(onboardingNumberClaimEvents).set({ status: input.unavailable ? "unavailable" : "failed", lastError: input.unavailable ? "The selected number is no longer available." : "Number provisioning failed.", completedAt: new Date(), updatedAt: new Date() }).where(and(eq(onboardingNumberClaimEvents.id, input.claimId), eq(onboardingNumberClaimEvents.businessId, input.businessId))).returning({ purpose: onboardingNumberClaimEvents.purpose, e164: onboardingNumberClaimEvents.requestedE164 }))[0];
    if (claim) await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_purchase_failed", key: `number_purchase_failed:${input.claimId}`, params: { number: claim.e164, unavailable: input.unavailable } });
    // An approved registration picks another number and tries again.
    if (claim) await releaseRegistrationClaimInTransaction(tx, { businessId: input.businessId, claimId: input.claimId });
    if (claim?.purpose === "replacement") await tx.update(businesses).set({ phoneNumberReplacementReservedAt: null, updatedAt: new Date() }).where(and(eq(businesses.id, input.businessId), sql`${businesses.phoneNumberReplacementReservedAt} = (SELECT reserved_at FROM onboarding_number_claim_events WHERE id = ${input.claimId}::uuid)`));
    else if (claim && claim.purpose !== "extra") {
      // Back to picking a number, from claiming one only: an API claim leaves a business on an earlier step where it is.
      await tx.update(businesses).set({ onboardingStage: "phone_number", updatedAt: new Date() }).where(and(eq(businesses.id, input.businessId), eq(businesses.onboardingStage, "phone_number_claiming")));
      await failNumberTrialInTransaction(tx, { businessId: input.businessId, claimId: input.claimId });
    }
  });
}

/**
 * Moves a direct business past the number step without a number. A partner's
 * business has no number step, so only a direct business skips. The country
 * of the browser's time zone, which the number step shows, decides whether we
 * sell numbers there; without a zone, the country the owner picked does. A
 * zone with no country gets no number, so it can skip too. The country is
 * logged. A request from a sanctioned country can't skip, as the number step
 * offers it no way on.
 */
export async function skipOnboardingNumber(context: DomainContext, input: { userId: string; businessId: string; countryCode?: string | null; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined }): Promise<void> {
  const picked = input.countryCode?.trim().toUpperCase() || null;
  if (picked && !/^[A-Z]{2}$/.test(picked)) throw numberClaimError(400, "country_invalid", "Pick a country.");
  const detected = input.browserTimezone ? browserNumberCountry(input.browserTimezone) : null;
  const countryUnknown = Boolean(input.browserTimezone) && detected === null;
  const countryCode = detected ?? picked;
  // A sanctioned network is refused on every deployment, before anything is
  // read; a blocked time zone only on the cloud, once the business says where.
  assertNumberCountryAllowed(input.ipCountry, null, false);
  const moved = await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    const [business] = await tx.select({ stage: businesses.onboardingStage, partnerId: businesses.partnerId, deploymentMode: businesses.deploymentMode }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    assertNumberCountryAllowed(input.ipCountry, input.browserTimezone, business?.deploymentMode === "cloud");
    const stage = normalizeOnboardingStage(business?.stage, business);
    // From a later step, as from the dashboard, the skip only leaves the picker.
    if (business && !business.partnerId && isPastNumberStage(stage)) return false;
    if (!business || business.partnerId || stage !== "phone_number") throw numberClaimError(409, "invalid_onboarding_stage", "Number selection cannot be skipped at this onboarding stage.");
    // A direct cloud owner needs a number, unless we sell none in their
    // country or can't tell which country they're in.
    if (business.deploymentMode === "cloud" && !countryUnknown && (!countryCode || isNumberCountry(countryCode))) throw numberRequired();
    await tx.update(businesses).set({ onboardingStage: "attribution", updatedAt: new Date() }).where(and(eq(businesses.id, input.businessId), isNull(businesses.partnerId), inArray(businesses.onboardingStage, ["verify_phone", "phone_number", ...LEGACY_PHONE_STAGES])));
    // The setup guide treats the number as skipped too, and still offers one.
    await updateSetupGuideSkippedStepsInTransaction(tx, input.businessId, (current) => current.includes("phoneNumber") ? current : [...current, "phoneNumber"]);
    return true;
  });
  if (moved) console.info(JSON.stringify({ event: "onboarding.number_skipped", businessId: input.businessId, countryCode }));
}
