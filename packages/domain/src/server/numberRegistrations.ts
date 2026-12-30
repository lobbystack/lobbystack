import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { businesses, enqueueOutbox, numberRegistrations, phoneNumbers, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import type { CarrierRegistration, RegistrationState } from "@lobbystack/providers/telephony/numberRegistration";
import type { CarrierId, NumberKind, PurchaseRegistration } from "@lobbystack/providers/telephony/types";
import { LEGACY_PHONE_STAGES } from "@lobbystack/shared";
import { getPostHogDistinctIdForBusinessSystem, getPostHogDistinctIdForUser } from "@lobbystack/telemetry";

import { requireBusinessAdmin, requireBusinessMembership } from "../authz";
import { postBusinessNotificationInTransaction, resolveBusinessNotificationsInTransaction } from "./businessNotifications";
import type { DomainContext } from "./context";
import { loadEntitlement } from "./entitlement";
import { sightDashboardNumberCountry } from "./numberCountrySighting";
import { isNumberRegistrationCountry, NUMBER_REGISTRATION_KINDS } from "./numberRegistrationCountries";
import { extraNumbersSubscriptionLiveInTransaction } from "./extraNumbersSubscription";
import { registrationTrialRefusalInTransaction, trialClaimMarkKeysInTransaction } from "./numberTrials";
import { normalizeOnboardingStage, NUMBER_CLAIM_STAGES, scheduleWelcomeEmailInTransaction } from "./onboarding";
import { loadPartnerNumberStanding, newPartnerNumberRefusal } from "./partnerNumbers";
import { claimRefusal, refused } from "./phoneNumbers";
import { neutralRefusal } from "./publicRefusals";
import { isRestrictedNumberRequest } from "./trialEligibility";
import { recordProductEventInTransaction } from "./productEvents";

// Numbers in countries whose regulator wants the business on the paperwork
// (migration 0242). The business submits what the carrier asks for, the admin
// creates and submits the carrier's registration in the same request, and
// the worker follows the review and buys the number once the carrier
// approves. LobbyStack keeps the carrier's IDs and the outcome, never what was
// submitted. See docs/specs/international-numbers.md.

export { isNumberRegistrationCountry, NUMBER_REGISTRATION_KINDS, numberRegistrationCountries } from "./numberRegistrationCountries";

/** The most a number may cost the carrier each month to start a free trial, in US cents. Serbia's numbers, and Australia's under the same rule, cost more. */
export const NUMBER_REGISTRATION_TRIAL_MAX_CENTS = 700;

/** A review that runs past this fails, so a registration the carrier never answers doesn't stay open. */
export const NUMBER_REGISTRATION_MAX_REVIEW_MS = 60 * 86_400_000;
/** A submission the admin hasn't finished by now was cut off, such as by a restart, and fails, so the sweep stops reading its business. */
export const NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS = 10 * 60_000;
/** How long the sync waits between two reads of one registration. */
export const NUMBER_REGISTRATION_SYNC_INTERVAL_MS = 25 * 60_000;

export type NumberRegistrationStatus = "submitting" | "in_review" | "approved" | "rejected" | "failed" | "canceled";
export type NumberRegistrationSelection = { areaCode?: string; city?: string; regionCode?: string; preferredE164?: string };

export type NumberRegistrationView = {
  id: string;
  countryCode: string;
  kind: NumberKind;
  status: NumberRegistrationStatus;
  rejectedFields: string[];
  monthlyPriceCents: number | null;
  submittedAt: string | null;
  decidedAt: string | null;
};

function registrationError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Every refusal reads the same, whatever the reason. A neutral refusal's
 * reason (publicRefusals.ts) rides along for the log and telemetry only.
 */
function registrationUnavailable(reason?: string): Error {
  return Object.assign(registrationError(409, "number_registration_unavailable", "Phone numbers aren't available for this workspace in this country."), reason ? { reason } : {});
}

/**
 * Refuses a registration in a country without registrations, outside the
 * country the workspace's numbers are locked to, or from a blocked network or
 * time zone, with the same neutral refusal as every other. Records the sighting as a number search does.
 */
export async function assertNumberRegistrationCountry(context: DomainContext, input: { userId: string; businessId: string; countryCode: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<{ partnerBusiness: boolean }> {
  if (!isNumberRegistrationCountry(input.countryCode.toUpperCase())) throw registrationUnavailable("number_country_unavailable");
  const { cloud, partnerBusiness, sighting } = await sightDashboardNumberCountry(context, { ...input, trialCountries: [] });
  if (isRestrictedNumberRequest({ ipCountry: input.ipCountry, browserTimezone: input.browserTimezone, cloud })) throw registrationUnavailable("number_country_restricted");
  if (sighting?.refusal) throw registrationUnavailable(sighting.refusal);
  if (sighting && sighting.country !== input.countryCode.toUpperCase()) throw registrationUnavailable("number_country_mismatch");
  return { partnerBusiness: Boolean(partnerBusiness) };
}

/** The business's registrations, newest first. */
export async function listNumberRegistrations(context: DomainContext, input: { userId: string; businessId: string }): Promise<NumberRegistrationView[]> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const [business] = await tx.select({ partnerId: businesses.partnerId }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    const rows = await tx.select().from(numberRegistrations)
      .where(and(eq(numberRegistrations.businessId, input.businessId), inArray(numberRegistrations.status, ["in_review", "approved", "rejected"])))
      .orderBy(desc(numberRegistrations.createdAt)).limit(20);
    return rows.map((row) => ({
      id: row.id,
      countryCode: row.countryCode,
      kind: row.numberKind,
      status: row.status,
      rejectedFields: row.rejectedFields,
      // Partner businesses never expose the host's wholesale carrier price.
      monthlyPriceCents: business?.partnerId ? null : row.monthlyPriceCents,
      submittedAt: row.submittedAt?.toISOString() ?? null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
    }));
  });
}

/**
 * Opens a registration before the admin calls the carrier, so two requests
 * can't submit twice. A business with no number yet can open one in a
 * country this deployment opened: a direct business on a live plan, a free
 * trial, or a self-hosted server; or a partner's business whose partner tier
 * allows numbers and whose entitlement is live on the cloud.
 * The caller has checked the country against the workspace's locked one.
 */
export async function beginNumberRegistration(context: DomainContext, input: { userId: string; businessId: string; countryCode: string; carrier: CarrierId; selection: NumberRegistrationSelection; monthlyPriceCents?: number | undefined; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<{ id: string; kind: NumberKind }> {
  const countryCode = input.countryCode.toUpperCase();
  const kind = NUMBER_REGISTRATION_KINDS[countryCode];
  if (!kind || !isNumberRegistrationCountry(countryCode)) throw registrationUnavailable("number_country_unavailable");
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    const [business] = await tx.select({ partnerId: businesses.partnerId, deploymentMode: businesses.deploymentMode, onboardingStage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    if (!business) throw registrationUnavailable();
    let trial = false;
    let trialMarks: { version: number | null; userKey: string | null; phoneKey: string | null } | null = null;
    if (business.partnerId) {
      // A partner's business gets its numbers under its partner's tier (migrations 0147 and 0261),
      // never through the host's direct plans, extra numbers add-on, or free trial.
      const standing = await loadPartnerNumberStanding(tx, business.partnerId);
      const partnerRefusal = newPartnerNumberRefusal(standing, business.deploymentMode);
      if (partnerRefusal) throw refused(partnerRefusal);
      if (!NUMBER_CLAIM_STAGES.includes(normalizeOnboardingStage(business.onboardingStage))) throw refused("invalid_onboarding_stage");
      if (business.deploymentMode === "cloud" && !(await loadEntitlement(tx, input.businessId)).live) throw refused("partner_numbers_unavailable");
    } else if (business.deploymentMode === "cloud") {
      // On the cloud, a paying business buys at the carrier's price through the extra numbers add-on.
      // One that doesn't pay can submit for its free trial, for a number cheap enough to give away,
      // once it passes every free trial's checks, the verified mobile among them.
      if ((await loadEntitlement(tx, input.businessId)).live) {
        if (!(await extraNumbersSubscriptionLiveInTransaction(tx, input.businessId))) throw refused("extra_numbers_subscription_required");
        // The add-on bills the number at the price the registration keeps, so one without a price would never be billed.
        if (input.monthlyPriceCents === undefined) throw registrationError(503, "number_price_unavailable", "We couldn't get this number's price. Try again in a few minutes.");
      } else {
        if (input.monthlyPriceCents === undefined || input.monthlyPriceCents > NUMBER_REGISTRATION_TRIAL_MAX_CENTS) throw neutralRefusal("trial_not_available");
        const refusal = await registrationTrialRefusalInTransaction(tx, { userId: input.userId, businessId: input.businessId, countryCode, ipCountry: input.ipCountry, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash });
        if (refusal) throw neutralRefusal(refusal);
        trialMarks = await trialClaimMarkKeysInTransaction(tx, input.userId);
        trial = true;
      }
    }
    const [held] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
    if (held) throw registrationUnavailable();
    // A submission the admin never finished, such as one cut off mid-request, gives way to a new one.
    await tx.delete(numberRegistrations).where(and(eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "submitting"), lt(numberRegistrations.createdAt, new Date(Date.now() - NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS))));
    const [created] = await tx.insert(numberRegistrations).values({ businessId: input.businessId, createdBy: input.userId, carrier: input.carrier, countryCode, numberKind: kind, selection: input.selection, trial, ...(trial ? { trialDeviceHash: input.deviceHash ?? null, trialBrowserTimezone: input.browserTimezone?.slice(0, 64) ?? null, trialUserKey: trialMarks?.userKey ?? null, trialPhoneKey: trialMarks?.phoneKey ?? null, trialKeyVersion: trialMarks?.version ?? null } : {}), ...(input.monthlyPriceCents !== undefined ? { monthlyPriceCents: input.monthlyPriceCents } : {}) })
      .onConflictDoNothing().returning({ id: numberRegistrations.id });
    if (!created) throw registrationError(409, "number_registration_exists", "This workspace already has a registration for this country.");
    return { id: created.id, kind };
  });
}

/** Records what the carrier created, now in review. */
export async function recordNumberRegistrationSubmitted(context: DomainContext, input: { userId: string; businessId: string; registrationId: string; registration: CarrierRegistration }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    const now = new Date();
    const [row] = await tx.update(numberRegistrations).set({
      status: "in_review",
      carrierRegistrationId: input.registration.registrationId,
      carrierEndUserId: input.registration.endUserId ?? null,
      carrierAddressId: input.registration.addressId ?? null,
      carrierDocumentIds: input.registration.documentIds,
      submittedAt: now,
      lastSyncedAt: now,
      updatedAt: now,
    }).where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "submitting")))
      .returning({ countryCode: numberRegistrations.countryCode, kind: numberRegistrations.numberKind, carrier: numberRegistrations.carrier });
    if (!row) throw new Error("The number registration is no longer being submitted.");
    // Onboarding finishes while the carrier reviews; the number joins the business once it's bought.
    const completedRows = await tx.update(businesses).set({ onboardingStage: "complete", updatedAt: now }).where(and(eq(businesses.id, input.businessId), isNull(businesses.partnerId), inArray(businesses.onboardingStage, ["verify_phone", "phone_number", ...LEGACY_PHONE_STAGES]))).returning({ id: businesses.id });
    if (completedRows.length) await scheduleWelcomeEmailInTransaction(tx, input.businessId, now);
    await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: ["number_registration_rejected"], now });
    await recordProductEventInTransaction(tx, { name: "billing.number_registration_submitted", businessId: input.businessId, distinctId: getPostHogDistinctIdForUser(input.userId), properties: { countryCode: row.countryCode, kind: row.kind, carrier: row.carrier } });
  });
}

/** Drops a registration whose submission failed. The carrier's objects are already gone. */
export async function abandonNumberRegistration(context: DomainContext, input: { userId: string; businessId: string; registrationId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await tx.delete(numberRegistrations).where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "submitting")));
  });
}

/** What the worker needs to read a registration's status, or null when it's no longer in review. */
export async function numberRegistrationToSync(context: DomainContext, input: { businessId: string; registrationId: string }): Promise<{ carrier: string; registrationId: string } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select({ carrier: numberRegistrations.carrier, registrationId: numberRegistrations.carrierRegistrationId }).from(numberRegistrations)
      .where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "in_review"))).limit(1);
    return row?.registrationId ? { carrier: row.carrier, registrationId: row.registrationId } : null;
  });
}

/** The business's registrations in review that the sync hasn't read lately. */
export async function dueNumberRegistrations(context: DomainContext, input: { businessId: string; now?: Date }): Promise<string[]> {
  const before = new Date((input.now ?? new Date()).getTime() - NUMBER_REGISTRATION_SYNC_INTERVAL_MS);
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) =>
    (await tx.select({ id: numberRegistrations.id }).from(numberRegistrations)
      .where(and(eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "in_review"), or(isNull(numberRegistrations.lastSyncedAt), lt(numberRegistrations.lastSyncedAt, before)))).limit(20)).map((row) => row.id));
}

/**
 * Fails the business's submissions older than NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS.
 * Nothing reached the carrier's records for them, so there's nothing to read.
 * Returns how many failed.
 */
export async function failStaleNumberRegistrationSubmissions(context: DomainContext, input: { businessId: string; now?: Date }): Promise<number> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) =>
    (await tx.update(numberRegistrations).set({ status: "failed", updatedAt: now })
      .where(and(eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "submitting"), lt(numberRegistrations.createdAt, new Date(now.getTime() - NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS))))
      .returning({ id: numberRegistrations.id })).length);
}

/** Queues a read of the registration's status, as the carrier's webhook does. */
export async function enqueueNumberRegistrationSync(context: DomainContext, input: { businessId: string; registrationId: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select({ id: numberRegistrations.id }).from(numberRegistrations).where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "in_review"))).limit(1);
    if (!row) return false;
    await enqueueNumberRegistrationSyncInTransaction(tx, input);
    return true;
  });
}

async function enqueueNumberRegistrationSyncInTransaction(tx: DatabaseTransaction, input: { businessId: string; registrationId: string }): Promise<void> {
  // One read a minute is enough however many callbacks arrive.
  await enqueueOutbox(tx, { topic: "numberRegistration.sync", businessId: input.businessId, aggregateType: "number_registration", aggregateId: input.registrationId, dedupeKey: `number-registration:${input.registrationId}:sync:${Math.floor(Date.now() / 60_000)}`, payload: { registrationId: input.registrationId } });
}

/** What the carrier says about a registration: its review, or `missing` when it has no such registration any more. */
export type NumberRegistrationReading = RegistrationState | { status: "missing" };

/**
 * Applies what the carrier says about a registration in review. Approval
 * queues the number's purchase; rejection tells the business; a registration
 * the carrier no longer has, or a review past NUMBER_REGISTRATION_MAX_REVIEW_MS,
 * fails and tells the business as a rejection does. Returns the new status.
 */
export async function applyNumberRegistrationState(context: DomainContext, input: { businessId: string; registrationId: string; state: NumberRegistrationReading; now?: Date }): Promise<NumberRegistrationStatus | null> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select().from(numberRegistrations).where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "in_review"))).limit(1).for("update");
    if (!row) return null;
    const expired = input.state.status === "in_review" && row.submittedAt !== null && now.getTime() - row.submittedAt.getTime() > NUMBER_REGISTRATION_MAX_REVIEW_MS;
    if (input.state.status === "in_review" && !expired) {
      await tx.update(numberRegistrations).set({ lastSyncedAt: now, updatedAt: now }).where(eq(numberRegistrations.id, row.id));
      return "in_review";
    }
    const state = input.state;
    const status: NumberRegistrationStatus = expired || state.status === "missing" ? "failed" : state.status;
    await tx.update(numberRegistrations).set({
      status,
      decidedAt: now,
      lastSyncedAt: now,
      ...(state.status === "rejected" ? { rejectionReason: state.reason?.slice(0, 2000) ?? null, rejectedFields: state.flagged.slice(0, 50) } : {}),
      updatedAt: now,
    }).where(eq(numberRegistrations.id, row.id));
    const hours = row.submittedAt ? Math.round((now.getTime() - row.submittedAt.getTime()) / 3_600_000) : 0;
    await recordProductEventInTransaction(tx, { name: "billing.number_registration_decided", businessId: input.businessId, distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId), actorType: "system", properties: { countryCode: row.countryCode, kind: row.numberKind, carrier: row.carrier, outcome: status, hoursInReview: hours } });
    if (status === "approved") {
      await enqueueOutbox(tx, { topic: "numberRegistration.purchase", businessId: input.businessId, aggregateType: "number_registration", aggregateId: row.id, dedupeKey: `number-registration:${row.id}:purchase`, payload: { registrationId: row.id } });
      await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_registration_approved", key: `number_registration_approved:${row.id}`, params: { countryCode: row.countryCode } });
    } else {
      await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_registration_rejected", key: `number_registration_rejected:${row.id}`, params: { countryCode: row.countryCode } });
    }
    return status;
  });
}

/** An approved registration waiting for its number, with what the worker searches and claims with. */
export type ApprovedNumberRegistration = { id: string; carrier: CarrierId; countryCode: string; kind: NumberKind; selection: NumberRegistrationSelection; createdBy: string | null; monthlyPriceCents: number | null };

export async function approvedNumberRegistration(context: DomainContext, input: { businessId: string; registrationId: string }): Promise<ApprovedNumberRegistration | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select().from(numberRegistrations).where(and(eq(numberRegistrations.id, input.registrationId), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "approved"), isNull(numberRegistrations.claimId))).limit(1);
    return row ? { id: row.id, carrier: row.carrier as CarrierId, countryCode: row.countryCode, kind: row.numberKind, selection: row.selection, createdBy: row.createdBy, monthlyPriceCents: row.monthlyPriceCents } : null;
  });
}

/**
 * Reserves the number the worker picked for an approved registration and
 * queues its purchase, through the claim rules every number goes by. The
 * claim carries the registration's ID, so the purchase goes under it.
 */
export async function reserveRegisteredNumberClaim(context: DomainContext, input: { businessId: string; registration: ApprovedNumberRegistration; e164: string }): Promise<string> {
  const { registration } = input;
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const selection = { countryCode: registration.countryCode, kind: registration.kind, carrier: registration.carrier, registrationId: registration.id, sms: false, ...registration.selection.areaCode ? { areaCode: registration.selection.areaCode } : {}, ...(registration.monthlyPriceCents !== null ? { monthlyPriceCents: registration.monthlyPriceCents } : {}) };
    let result;
    try {
      result = await tx.execute(sql`SELECT app.reserve_registered_number_claim(${input.businessId}::uuid, ${registration.id}::uuid, ${input.e164}::text, ${JSON.stringify(selection)}::jsonb) AS id`);
    } catch (error) {
      throw claimRefusal(error) ?? error;
    }
    const claimId = String((result.rows[0] as { id?: unknown } | undefined)?.id ?? "");
    if (!claimId) throw new Error("Number claim could not be reserved.");
    await enqueueOutbox(tx, { topic: "phoneNumber.provision", businessId: input.businessId, aggregateType: "number_claim", aggregateId: claimId, dedupeKey: `phone-claim:${claimId}:provision`, payload: { claimId } });
    return claimId;
  });
}

/** The carrier IDs a claim's purchase goes under, when the claim came from a business's own registration. */
export async function purchaseRegistrationFor(context: DomainContext, input: { businessId: string; selection: Record<string, unknown> | null | undefined }): Promise<PurchaseRegistration | undefined> {
  const id = input.selection?.registrationId;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select({ registrationId: numberRegistrations.carrierRegistrationId, addressId: numberRegistrations.carrierAddressId }).from(numberRegistrations)
      .where(and(eq(numberRegistrations.id, id), eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.status, "approved"))).limit(1);
    if (!row?.registrationId) throw new Error("The claim's number registration isn't approved.");
    return { registrationId: row.registrationId, ...(row.addressId ? { addressId: row.addressId } : {}) };
  });
}
