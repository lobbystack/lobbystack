import { DateTime } from "luxon";
import { and, desc, eq, gt, gte, inArray, isNull, lte, ne, notInArray, sql } from "drizzle-orm";

import { agentOfRow, agents, businesses, calls, onboardingNumberClaimEvents, defaultAgentOf, enqueueOutbox, numberTrials, numberWaitlist, onboardingPhoneVerifications, phoneNumbers, users, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { numberCountryReady } from "@lobbystack/providers/telephony/config";
import { CARRIERS_FORWARDING_REFUSED_CALLS, CARRIERS_WITH_STAFF_FIRST, isCarrierId, type CarrierId, type NumberRoutingMode } from "@lobbystack/providers/telephony/types";
import { isTrialTransferPhone, transferPhoneRefusal } from "@lobbystack/providers/telephony/transferPhone";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";
import { errorCode, normalizeInterfaceLocale, type InterfaceLocale } from "@lobbystack/shared";

import { AuthorizationError, hasMinimumRole, requireBusinessAdmin, requireBusinessMembership } from "../authz";
import { enqueueAgentSnapshotRefresh } from "./agentSnapshot";
import { admitRefusedCallForwardInTransaction } from "./concurrentCalls";
import type { DomainContext } from "./context";
import { loadEntitlement } from "./entitlement";
import { postBusinessNotificationInTransaction, resolveBusinessNotificationsInTransaction } from "./businessNotifications";
import { businessGetsHostEmails } from "./hostEmails";
import { loadPartnerNumberStanding } from "./partnerNumbers";
import { sharedSmsSender } from "./smsSender";
import { numberCountryLocked } from "./numberCountryLock";
import { neutralRefusal } from "./publicRefusals";
import { recordBusinessNumberCountryInTransaction, sightNumberCountryInTransaction } from "./numberCountrySighting";
import { browserNumberCountry, hostTrialCountryRefusal, isDisposableTrialIdentity, isRestrictedNumberRequest, trialNeedsPhoneVerification, type NumberCountryRefusal } from "./trialEligibility";
import { getVoiceSecondsLeftInTransaction, readEndedVoiceSecondsLeftInTransaction } from "./usage";
import { greetingName } from "./emailGreeting";
import { recordProductEventInTransaction } from "./productEvents";
import { numberRegistrationCountries } from "./numberRegistrationCountries";
import { startRegisteredNumberChargeInTransaction } from "./registeredNumberCharges";
import { NO_NUMBER_TRIAL_MARK_KEYS, numberTrialMarkKeys, numberTrialMarkSecret, type NumberTrialMarkKeys } from "./numberTrialMarks";

export { numberCountryLocked } from "./numberCountryLock";

export type NumberCountry = "US" | "CA" | "PR" | "GB" | "AU" | "NZ";

export const NUMBER_TRIAL_DAYS = 14;

const NUMBER_COUNTRIES: NumberCountry[] = ["US", "CA", "PR", "GB", "AU", "NZ"];

/**
 * Countries we sell numbers in. The US, Canada and Puerto Rico need no
 * registration; the others need what the country's carrier asks for, such as
 * the regulatory bundle Twilio approved for LobbyStack and its address, or a
 * Telnyx requirement group. See docs/voice/runtime.md.
 */
export function numberCountries(env: NodeJS.ProcessEnv = process.env): NumberCountry[] {
  return NUMBER_COUNTRIES.filter((country) => numberCountryReady(country, env));
}

/** Whether this deployment issues 14-day free trial phone numbers without a paid plan. Disabled by default. */
export function hostFreeNumberTrialsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HOST_FREE_NUMBER_TRIALS_ENABLED?.trim().toLowerCase() === "true";
}

/** Countries with a free trial number. Off by default; when enabled, Australia stays paid only ($8.25/month). */
export function trialCountries(env: NodeJS.ProcessEnv = process.env): NumberCountry[] {
  if (!hostFreeNumberTrialsEnabled(env)) return [];
  return numberCountries(env).filter((country) => country !== "AU");
}

/**
 * The countries a free trial's mobile can come from: the trial countries, and
 * the countries where a business registers with the carrier for its own
 * number, whose trial needs the same verified mobile.
 */
export function trialPhoneCountries(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!hostFreeNumberTrialsEnabled(env)) return [];
  return [...trialCountries(env), ...numberRegistrationCountries(env)];
}

export function isNumberCountry(value: string | null | undefined, env: NodeJS.ProcessEnv = process.env): value is NumberCountry {
  return Boolean(value) && (numberCountries(env) as string[]).includes(value!.toUpperCase());
}

/** The end of the trial's 14th day in the business's time zone. Day 1 is the day the number was bought. */
export function numberTrialEndsAt(startedAt: Date, timezone: string): Date {
  return DateTime.fromJSDate(startedAt).setZone(timezone).startOf("day").plus({ days: NUMBER_TRIAL_DAYS }).toJSDate();
}

/** Twilio bills a number a month at a time from its purchase, so we keep a trial number until the day before the next bill. */
export function numberTrialReleaseAt(startedAt: Date): Date {
  return DateTime.fromJSDate(startedAt).toUTC().plus({ months: 1 }).minus({ days: 1 }).toJSDate();
}

type TrialEmail = "day10" | "day13" | "ended" | "minutes_out";

/** When each reminder goes out: 9 a.m. in the business's time zone on day 10, day 13 and the day after the trial. */
export function numberTrialEmailDueAt(email: Exclude<TrialEmail, "minutes_out">, endsAt: Date, timezone: string): Date {
  const end = DateTime.fromJSDate(endsAt).setZone(timezone);
  const day = email === "day10" ? end.minus({ days: 5 }) : email === "day13" ? end.minus({ days: 2 }) : end;
  return day.startOf("day").plus({ hours: 9 }).toJSDate();
}

/**
 * Starts the trial clock when the worker has bought the trial number. The
 * number is scheduled for release when its paid month runs out, and calls
 * transfer only to the verified mobile of whoever claimed the trial while it
 * lasts: the owner, an admin, or a partner member who opened the business.
 */
export async function activateNumberTrialInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; claimId: string; phoneNumberId: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const business = (await tx.select({ timezone: businesses.timezone }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
  if (!business) return false;
  const [trial] = await tx.update(numberTrials)
    .set({ status: "active", phoneNumberId: input.phoneNumberId, startedAt: now, endsAt: numberTrialEndsAt(now, business.timezone), updatedAt: now })
    .where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.claimId, input.claimId), eq(numberTrials.status, "reserved")))
    .returning({ verifiedPhone: numberTrials.verifiedPhone });
  if (!trial) return false;
  await tx.update(phoneNumbers)
    .set({ reclaimScheduledAt: numberTrialReleaseAt(now), reclaimReason: "trial", updatedAt: now })
    .where(and(eq(phoneNumbers.id, input.phoneNumberId), eq(phoneNumbers.businessId, input.businessId)));
  // A trial without a verified mobile leaves the agent's transfer number as it is.
  await tx.update(agents).set({ ...(trial.verifiedPhone ? { transferNumber: trial.verifiedPhone } : {}), updatedAt: now }).where(defaultAgentOf(input.businessId));
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "business", aggregateId: input.businessId, dedupeKey: `business:${input.businessId}:snapshot:trial:${input.claimId}`, payload: { businessId: input.businessId, reason: "number_trial_started" } });
  return true;
}

/** During a trial, calls transfer only to the mobile its claimer verified. That phone, or null when there's no trial. */
export async function trialTransferNumberInTransaction(tx: DatabaseTransaction, input: { businessId: string }): Promise<string | null> {
  const trial = (await tx.select({ verifiedPhone: numberTrials.verifiedPhone }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), inArray(numberTrials.status, ["reserved", "active", "ended"]))).limit(1))[0];
  return trial?.verifiedPhone ?? null;
}

/** trialTransferNumberInTransaction in a transaction of its own. */
export async function trialTransferNumber(context: DomainContext, input: { businessId: string }): Promise<string | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await trialTransferNumberInTransaction(tx, input));
}

const E164 = /^\+[1-9]\d{6,14}$/;

export type TransferNumberRefusal = "transfer_country_unsupported" | "transfer_number_type_unsupported" | "transfer_number_own_line" | "trial_transfer_locked" | "trial_transfer_us_canada_only";

/**
 * Why calls to this business can't go to this number, or null when they can.
 * Every number calls leave for goes by it: the transfer numbers, the staff
 * phone and the forward when the agent can't answer. The number must be in a
 * country Twilio lets us call, not a premium-rate, shared-cost or personal
 * number, and not one of this business's own LobbyStack numbers. During a free
 * number trial, it must be the mobile the trial's claimer verified; a trial
 * without one allows ordinary US, Canadian and Puerto Rican numbers and
 * mobiles verified in this business, so a trial can't send calls abroad on our
 * account.
 */
export async function transferNumberRefusalInTransaction(tx: DatabaseTransaction, input: { businessId: string; phone: string }): Promise<TransferNumberRefusal | null> {
  const refusal = transferPhoneRefusal(input.phone);
  if (refusal) return refusal === "country" ? "transfer_country_unsupported" : "transfer_number_type_unsupported";
  // Sending a call to the business's own LobbyStack line would loop back to the agent.
  const own = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.e164, input.phone), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
  if (own.length) return "transfer_number_own_line";
  const trial = (await tx.select({ verifiedPhone: numberTrials.verifiedPhone }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), inArray(numberTrials.status, ["reserved", "active", "ended"]))).limit(1))[0];
  if (!trial) return null;
  if (trial.verifiedPhone) return input.phone === trial.verifiedPhone ? null : "trial_transfer_locked";
  if (isTrialTransferPhone(input.phone)) return null;
  const verified = await tx.select({ id: onboardingPhoneVerifications.id }).from(onboardingPhoneVerifications)
    .where(and(eq(onboardingPhoneVerifications.businessId, input.businessId), eq(onboardingPhoneVerifications.phoneE164, input.phone), eq(onboardingPhoneVerifications.status, "approved"))).limit(1);
  return verified.length ? null : "trial_transfer_us_canada_only";
}

/** transferNumberRefusalInTransaction in a transaction of its own. */
export async function transferNumberRefusal(context: DomainContext, input: { businessId: string; phone: string }): Promise<TransferNumberRefusal | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await transferNumberRefusalInTransaction(tx, input));
}

const TRANSFER_REFUSAL_ERRORS: Record<TransferNumberRefusal, { status: number; message: string }> = {
  transfer_country_unsupported: { status: 400, message: "Your agent can't transfer calls to this country yet." },
  transfer_number_type_unsupported: { status: 400, message: "Calls can't transfer to premium-rate, shared-cost or personal numbers." },
  transfer_number_own_line: { status: 400, message: "The transfer number can't be your LobbyStack number." },
  trial_transfer_locked: { status: 409, message: "During the free trial, calls can only transfer to the mobile of the person who claimed the trial." },
  trial_transfer_us_canada_only: { status: 409, message: "During the free trial, calls can only transfer to US and Canadian numbers or a mobile verified in this business." },
};

/** Throws when a number fails transferNumberRefusalInTransaction or isn't a valid E.164 number. */
export async function assertTransferNumberAllowed(tx: DatabaseTransaction, input: { businessId: string; phone: string }): Promise<void> {
  if (!E164.test(input.phone)) throw Object.assign(new Error("Enter a valid phone number."), { status: 400, code: "transfer_number_invalid" });
  const refusal = await transferNumberRefusalInTransaction(tx, input);
  if (refusal) throw Object.assign(new Error(TRANSFER_REFUSAL_ERRORS[refusal].message), { status: TRANSFER_REFUSAL_ERRORS[refusal].status, code: refusal });
}

/** A failed purchase doesn't use up the trial. */
export async function failNumberTrialInTransaction(tx: DatabaseTransaction, input: { businessId: string; claimId: string }): Promise<void> {
  await tx.update(numberTrials).set({ status: "failed", updatedAt: new Date() }).where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.claimId, input.claimId), eq(numberTrials.status, "reserved")));
}

/**
 * The business paid: its trial number becomes its number. This clears the
 * release, and puts the number back on the agent if the trial had
 * ended or run out of minutes.
 */
export async function convertNumberTrialInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<boolean> {
  const now = input.now ?? new Date();
  const [trial] = await tx.update(numberTrials)
    .set({ status: "converted", updatedAt: now })
    .where(and(eq(numberTrials.businessId, input.businessId), inArray(numberTrials.status, ["active", "ended"])))
    .returning({ phoneNumberId: numberTrials.phoneNumberId });
  if (trial) await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: TRIAL_NOTIFICATION_KINDS, now });
  if (!trial?.phoneNumberId) return false;
  // A trial number bought under the business's own registration costs what the carrier charges from now on.
  await startRegisteredNumberChargeInTransaction(tx, { businessId: input.businessId, phoneNumberId: trial.phoneNumberId });
  const restored = await tx.update(phoneNumbers)
    .set({ reclaimScheduledAt: null, reclaimReason: null, updatedAt: now })
    .where(and(eq(phoneNumbers.id, trial.phoneNumberId), eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), eq(phoneNumbers.reclaimReason, "trial")))
    .returning({ id: phoneNumbers.id });
  if (restored.length) await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: trial.phoneNumberId, mode: "receptionist" });
  return true;
}

/**
 * Whether someone pays for the trial's number now, so it stays the
 * business's: a direct business's live plan, or for a partner's business,
 * its partner's paid tier. A partner's business pays its partner, which
 * doesn't keep the partner's trial number.
 */
export async function trialNumberPaidForInTransaction(tx: DatabaseTransaction, businessId: string): Promise<boolean> {
  const business = (await tx.select({ partnerId: businesses.partnerId }).from(businesses).where(eq(businesses.id, businessId)).limit(1))[0];
  if (business?.partnerId) return (await loadPartnerNumberStanding(tx, business.partnerId)).paidTier;
  return (await loadEntitlement(tx, businessId)).live;
}

/**
 * The partner paid for a tier: its trial number, if one of its businesses
 * still holds it, becomes one of the partner's numbers, as a direct
 * business's trial number does when it pays. The worker runs this after it
 * reconciles the partner's tier. A business the partner released keeps its
 * trial as the host's. Returns whether a trial converted.
 */
export async function keepPartnerTrialNumber(context: DomainContext, input: { partnerId: string; now?: Date }): Promise<boolean> {
  const businessId = await withBusinessTransaction(context.db, { actorType: "worker" }, async (tx) => (await tx.execute<{ business_id: string | null }>(sql`select app.partner_number_trial_business(${input.partnerId}::uuid) as business_id`)).rows[0]?.business_id ?? null);
  if (!businessId) return false;
  return await withBusinessTransaction(context.db, { businessId, actorType: "worker" }, async (tx) => {
    const business = (await tx.select({ partnerId: businesses.partnerId }).from(businesses).where(eq(businesses.id, businessId)).limit(1))[0];
    if (business?.partnerId !== input.partnerId || !await trialNumberPaidForInTransaction(tx, businessId)) return false;
    return await convertNumberTrialInTransaction(tx, { businessId, ...(input.now ? { now: input.now } : {}) });
  });
}

/** A paid plan is live: a trial number becomes the business's number, and a release scheduled when an earlier plan ended is called off. */
export async function keepBusinessNumbersInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  await convertNumberTrialInTransaction(tx, { businessId: input.businessId, now });
  await tx.update(phoneNumbers)
    .set({ reclaimScheduledAt: null, reclaimReason: null, updatedAt: now })
    .where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), eq(phoneNumbers.reclaimReason, "subscription_ended")));
  await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: ["number_release_soon"], now });
}

/**
 * We released a number a trial or an ended plan gave up. The bell says so
 * until the business gets a number again, or for 30 days, and the trial's
 * ended item or the release reminder gives way to it.
 */
export async function postNumberReleasedInTransaction(tx: DatabaseTransaction, input: { businessId: string; phoneNumberId: string; e164: string; trial: boolean; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: ["trial_ended", "trial_minutes_used_up", "number_release_soon"], now });
  await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_released", key: `number_released:${input.phoneNumberId}`, params: { number: input.e164, trial: input.trial }, expiresAt: new Date(now.getTime() + NUMBER_RELEASE_GRACE_DAYS * 86_400_000), now });
}

/** The trial's bell items, which a paid plan clears. */
const TRIAL_NOTIFICATION_KINDS = ["trial_ending", "trial_ended", "trial_minutes_used_up"] as const;

export const NUMBER_RELEASE_GRACE_DAYS = 30;

/** The paid plan ended: the business keeps its numbers for 30 more days, then we release them. */
export async function scheduleNumberReleaseInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  // Every hosted business texts from the shared sender, so it's never released.
  const shared = sharedSmsSender();
  await tx.update(phoneNumbers)
    .set({ reclaimScheduledAt: new Date(now.getTime() + NUMBER_RELEASE_GRACE_DAYS * 86_400_000), reclaimReason: "subscription_ended", updatedAt: now })
    .where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), isNull(phoneNumbers.reclaimScheduledAt), ...(shared ? [ne(phoneNumbers.e164, shared)] : [])));
}

/** The owner canceled at the end of the period: tell them when the plan ends and when we release the number. A partner's business never gets the host's notice. */
export async function queuePlanCancelNoticeInTransaction(tx: DatabaseTransaction, input: { businessId: string; periodEnd: Date }): Promise<void> {
  if (!await businessGetsHostEmails(tx, input.businessId)) return;
  const number = (await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), isNull(phoneNumbers.reclaimScheduledAt))).limit(1))[0];
  if (!number) return;
  const releaseAt = new Date(input.periodEnd.getTime() + NUMBER_RELEASE_GRACE_DAYS * 86_400_000);
  await enqueueOutbox(tx, {
    topic: "phoneNumber.releaseEmail",
    businessId: input.businessId,
    aggregateType: "phone_number",
    aggregateId: number.id,
    dedupeKey: `phone-number:${number.id}:release-email:canceled:${input.periodEnd.toISOString().slice(0, 10)}`,
    payload: { phoneNumberId: number.id, kind: "canceled", periodEnd: input.periodEnd.toISOString(), releaseAt: releaseAt.toISOString() },
  });
}

/** Three days before we release a number whose plan ended, remind the owner. A partner's business never gets the host's reminder. */
export async function sweepNumberReleases(context: DomainContext, input: { businessId: string; now?: Date }): Promise<number> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    if (!await businessGetsHostEmails(tx, input.businessId)) return 0;
    const due = await tx.select({ id: phoneNumbers.id, e164: phoneNumbers.e164, reclaimScheduledAt: phoneNumbers.reclaimScheduledAt }).from(phoneNumbers)
      .where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), eq(phoneNumbers.reclaimReason, "subscription_ended"), lte(phoneNumbers.reclaimScheduledAt, new Date(now.getTime() + 3 * 86_400_000)), gt(phoneNumbers.reclaimScheduledAt, now)));
    for (const number of due) {
      // The release date in the key sends one reminder per scheduled release, however often this runs.
      await enqueueOutbox(tx, { topic: "phoneNumber.releaseEmail", businessId: input.businessId, aggregateType: "phone_number", aggregateId: number.id, dedupeKey: `phone-number:${number.id}:release-email:soon:${number.reclaimScheduledAt!.toISOString().slice(0, 10)}`, payload: { phoneNumberId: number.id, kind: "release_soon", releaseAt: number.reclaimScheduledAt!.toISOString() } });
      await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "number_release_soon", key: `number_release_soon:${number.id}:${number.reclaimScheduledAt!.toISOString().slice(0, 10)}`, params: { number: number.e164, releaseAt: number.reclaimScheduledAt!.toISOString() }, expiresAt: number.reclaimScheduledAt!, now });
    }
    return due.length;
  });
}

/** The facts a release email needs. Null when the number was released or kept, the owner is gone, or it's a partner's business. */
export async function loadNumberReleaseEmail(context: DomainContext, input: { businessId: string; phoneNumberId: string }): Promise<{ to: string; locale: InterfaceLocale; firstName: string; businessName: string; number: string; timezone: string } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    if (!await businessGetsHostEmails(tx, input.businessId)) return null;
    const number = (await tx.select({ e164: phoneNumbers.e164, timezone: businesses.timezone }).from(phoneNumbers).innerJoin(businesses, eq(businesses.id, phoneNumbers.businessId))
      .where(and(eq(phoneNumbers.id, input.phoneNumberId), eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"))).limit(1))[0];
    if (!number) return null;
    const owner = (await tx.execute<{ email: string; name: string | null; preferred_locale: string; business_name: string }>(sql`select email, name, preferred_locale, business_name from app.resolve_business_owner_contact(${input.businessId}::uuid)`)).rows[0];
    if (!owner) return null;
    return { to: owner.email, locale: normalizeInterfaceLocale(owner.preferred_locale) ?? "en", firstName: greetingName(owner.name, owner.email), businessName: owner.business_name, number: number.e164, timezone: number.timezone };
  });
}

export type { NumberRoutingMode };

/**
 * Where a number's calls should go now, read from the trial and the staff
 * answers first setting. Routing jobs apply this instead of their own
 * payload, so two jobs that run out of order still leave the number where it
 * belongs. A trial's fallback wins over staff_first. Hours don't move a
 * number: the webhook applies them on each call. Null when the number is gone.
 */
export async function desiredNumberRouting(context: DomainContext, input: { businessId: string; phoneNumberId: string }): Promise<{ mode: NumberRoutingMode; providerPhoneId: string; e164: string; carrier: CarrierId; carrierConnectionId: string | null } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ providerPhoneId: phoneNumbers.providerPhoneId, e164: phoneNumbers.e164, carrier: phoneNumbers.carrier, carrierConnectionId: phoneNumbers.carrierConnectionId, trialStatus: numberTrials.status, minutesExhaustedAt: numberTrials.minutesExhaustedAt, staffFirstMode: agents.staffFirstMode })
      .from(phoneNumbers)
      .leftJoin(numberTrials, and(eq(numberTrials.phoneNumberId, phoneNumbers.id), inArray(numberTrials.status, ["active", "ended"])))
      .leftJoin(agents, agentOfRow(phoneNumbers.businessId, phoneNumbers.agentId))
      .where(and(eq(phoneNumbers.id, input.phoneNumberId), eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active")))
      .limit(1))[0];
    if (!row?.providerPhoneId) return null;
    const off = row.trialStatus === "ended" || (row.trialStatus === "active" && Boolean(row.minutesExhaustedAt));
    if (!isCarrierId(row.carrier)) throw new Error(`Phone number ${input.phoneNumberId} names an unknown carrier, ${row.carrier}.`);
    const staffFirst = Boolean(row.staffFirstMode) && row.staffFirstMode !== "never" && CARRIERS_WITH_STAFF_FIRST.includes(row.carrier);
    return { mode: off ? "fallback" : staffFirst ? "staff_first" : "receptionist", providerPhoneId: row.providerPhoneId, e164: row.e164, carrier: row.carrier, carrierConnectionId: row.carrierConnectionId };
  });
}

/**
 * Moves a number on or off its carrier's SIP path to the agent. Off
 * it, the carrier asks our voice webhook (/api/webhooks/<carrier>/voice)
 * what to do, which forwards the call to the owner or rejects it.
 */
export async function enqueueNumberRouting(tx: DatabaseTransaction, input: { businessId: string; phoneNumberId: string; mode: NumberRoutingMode }): Promise<void> {
  await enqueueOutbox(tx, {
    topic: "phoneNumber.route",
    businessId: input.businessId,
    aggregateType: "phone_number",
    aggregateId: input.phoneNumberId,
    dedupeKey: `phone-number:${input.phoneNumberId}:route:${input.mode}:${Date.now()}`,
    payload: { phoneNumberId: input.phoneNumberId, mode: input.mode },
  });
}

/**
 * The trial ran out of minutes. Calls ring the owner's phone from now on, and
 * the owner gets one email about it. Returns false when that already happened.
 * A partner's trial draws on the pool its partner's other businesses share, so
 * a refused call ends it only when the calls that ended used the minutes up.
 * Calls still open elsewhere refuse its calls only until they end.
 */
export async function markNumberTrialMinutesExhausted(context: DomainContext, input: { businessId: string; now?: Date }): Promise<boolean> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const running = (await tx.select({ id: numberTrials.id }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.status, "active"), isNull(numberTrials.minutesExhaustedAt))).limit(1))[0];
    if (!running) return false;
    const ended = await readEndedVoiceSecondsLeftInTransaction(tx, { businessId: input.businessId });
    if (ended.pooled && ended.seconds >= 60) return false;
    const [trial] = await tx.update(numberTrials)
      .set({ minutesExhaustedAt: now, updatedAt: now })
      .where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.status, "active"), isNull(numberTrials.minutesExhaustedAt)))
      .returning({ id: numberTrials.id, phoneNumberId: numberTrials.phoneNumberId });
    if (!trial?.phoneNumberId) return false;
    await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: trial.phoneNumberId, mode: "fallback" });
    await queueTrialEmail(tx, { businessId: input.businessId, trialId: trial.id, email: "minutes_out", now });
    return true;
  });
}

/**
 * After each call: a trial with less than a minute left starts forwarding now,
 * so the next caller reaches the owner instead of a busy signal. A partner's
 * trial counts the calls that ended, so seconds its partner's other
 * businesses hold for calls still open don't end it.
 */
export async function checkNumberTrialMinutes(context: DomainContext, input: { businessId: string }): Promise<boolean> {
  const seconds = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const trial = (await tx.select({ id: numberTrials.id }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.status, "active"), isNull(numberTrials.minutesExhaustedAt))).limit(1))[0];
    if (!trial) return null;
    const ended = await readEndedVoiceSecondsLeftInTransaction(tx, { businessId: input.businessId });
    return ended.pooled ? ended.seconds : (await getVoiceSecondsLeftInTransaction(tx, { businessId: input.businessId })).seconds;
  });
  return seconds !== null && seconds < 60 ? await markNumberTrialMinutesExhausted(context, input) : false;
}

/**
 * Where a call goes when the agent doesn't take it: a trial number out
 * of minutes, or any number whose plan is out of minutes or at its overage cap
 * (the trunk fails the call over to /api/webhooks/twilio/voice). It forwards
 * to the transfer number of the number's agent, or else the owner's verified phone, and
 * rejects only when neither exists or the transfer rules refuse both. An
 * ended trial lets the call go unanswered, as if the number were gone.
 * Forwarding uses no AI minutes, so it doesn't depend on the plan.
 *
 * With `call`, a carrier is asking about a call ringing now: a forward to the
 * line that forwarded the call here is refused, since it would loop, and a
 * forward records voice.call_forwarded. With the carrier's call ID too, the
 * forward has to fit under the business's forwards at once
 * (admitRefusedCallForwardInTransaction), and one that doesn't is rejected
 * and not recorded. Without `call`, the worker is asking for the forward a
 * carrier stores.
 */
export async function resolveNumberFallback(context: DomainContext, input: { businessId: string; e164: string; call?: { provider: CarrierId; forwardedFrom?: string | null | undefined; providerCallId?: string | undefined } }): Promise<{ action: "forward"; to: string } | { action: "reject" }> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ trialStatus: numberTrials.status, trialPhone: numberTrials.verifiedPhone, transferNumber: agents.transferNumber })
      .from(phoneNumbers)
      .leftJoin(numberTrials, and(eq(numberTrials.phoneNumberId, phoneNumbers.id), inArray(numberTrials.status, ["active", "ended"])))
      .leftJoin(agents, agentOfRow(phoneNumbers.businessId, phoneNumbers.agentId))
      .where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.e164, input.e164), eq(phoneNumbers.status, "active")))
      .limit(1))[0];
    if (!row || row.trialStatus === "ended") return { action: "reject" };
    // A trial transfers only to the phone its claimer verified. A trial without
    // one falls back to an owner who verified a mobile since claiming it.
    const ownerPhone = row.trialStatus === "active" && row.trialPhone
      ? row.trialPhone
      : (await tx.execute<{ phone: string | null }>(sql`select app.resolve_business_owner_verified_phone(${input.businessId}::uuid) as phone`)).rows[0]?.phone;
    // Forwarding a call back to the number it came in on would loop. A number
    // saved before a rule changed, or before a trial started, gets the rules again here.
    const candidates = [{ phone: row.transferNumber?.trim(), destination: "transfer_number" as const }, { phone: ownerPhone, destination: "owner_phone" as const }];
    let chosen: (typeof candidates)[number] & { phone: string } | undefined;
    for (const candidate of candidates) {
      const phone = candidate.phone;
      if (phone && E164.test(phone) && phone !== input.e164 && !await transferNumberRefusalInTransaction(tx, { businessId: input.businessId, phone })) {
        chosen = { ...candidate, phone };
        break;
      }
    }
    if (!chosen || (input.call && chosen.phone === input.call.forwardedFrom)) return { action: "reject" };
    if (input.call?.providerCallId && await admitRefusedCallForwardInTransaction(tx, { businessId: input.businessId, providerCallId: input.call.providerCallId })) return { action: "reject" };
    if (input.call) await recordProductEventInTransaction(tx, { name: "voice.call_forwarded", distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId), businessId: input.businessId, actorType: "worker", properties: { provider: input.call.provider, destination: chosen.destination, trial: row.trialStatus === "active" } });
    return { action: "forward", to: chosen.phone };
  });
}

/**
 * What a number's move to another agent must queue, in the transaction that
 * moves it. Calls read agents from the snapshot. The routing job picks up the
 * new agent's staff-first setting and, on a carrier that stores it, the
 * refused-call forward.
 */
export async function enqueueNumberAgentChange(tx: DatabaseTransaction, input: { businessId: string; phoneNumberId: string; agentId: string }): Promise<void> {
  await enqueueAgentSnapshotRefresh(tx, { businessId: input.businessId, agentId: input.agentId, change: "channel_moved" });
  await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: input.phoneNumberId, mode: "receptionist" });
}

/** The agent a number answers as, or undefined for a number the business doesn't hold. */
export async function numberAgentIdInTransaction(tx: DatabaseTransaction, input: { businessId: string; e164: string }): Promise<string | undefined> {
  return (await tx.select({ agentId: phoneNumbers.agentId }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.e164, input.e164), notInArray(phoneNumbers.status, ["reclaimed", "released"]))).limit(1))[0]?.agentId ?? undefined;
}

/**
 * Re-routes the business's numbers on carriers that store the refused-call
 * forward themselves, so they learn a new transfer number or owner phone.
 * Other carriers ask our voice webhook on each call and need nothing.
 */
export async function enqueueRefusedCallForwardRefresh(tx: DatabaseTransaction, businessId: string, agentId?: string): Promise<void> {
  // With an agent, only its numbers forward to its transfer number.
  const numbers = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.status, "active"), inArray(phoneNumbers.carrier, [...CARRIERS_FORWARDING_REFUSED_CALLS]), ...(agentId ? [eq(phoneNumbers.agentId, agentId)] : [])));
  for (const number of numbers) await enqueueNumberRouting(tx, { businessId, phoneNumberId: number.id, mode: "receptionist" });
}

/**
 * Re-routes each number whose carrier-stored forward no longer matches what
 * the fallback answers now. The hourly number sweep runs it, which catches
 * changes no write path queues a routing job for, such as a new owner.
 * Returns how many numbers it queued.
 */
export async function refreshStaleRefusedCallForwards(context: DomainContext, input: { businessId: string }): Promise<number> {
  const numbers = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) =>
    await tx.select({ id: phoneNumbers.id, e164: phoneNumbers.e164, stored: phoneNumbers.refusedCallsForwardTo }).from(phoneNumbers)
      .where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"), inArray(phoneNumbers.carrier, [...CARRIERS_FORWARDING_REFUSED_CALLS]))));
  let queued = 0;
  for (const number of numbers) {
    const forward = await resolveRefusedCallForward(context, { businessId: input.businessId, e164: number.e164 });
    if (forward === number.stored) continue;
    await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
      await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: number.id, mode: "receptionist" });
    });
    queued += 1;
  }
  return queued;
}

/**
 * The number a refused call to this business's number forwards to, or null
 * when it should fail. Never the dialled number or the line that forwarded
 * the call here, which would loop. Both the carrier voice webhooks and
 * carriers that store the forward themselves (CARRIERS_FORWARDING_REFUSED_CALLS)
 * go by it. A webhook passes the carrier as `provider`, which records the
 * forward as voice.call_forwarded. Twilio's webhooks also pass the call as
 * `providerCallId`, which counts the forward toward the business's forwards at
 * once and answers null past that limit.
 */
export async function resolveRefusedCallForward(context: DomainContext, input: { businessId: string; e164: string; forwardedFrom?: string | null | undefined; provider?: CarrierId; providerCallId?: string | undefined }): Promise<string | null> {
  const fallback = await resolveNumberFallback(context, { businessId: input.businessId, e164: input.e164, ...(input.provider ? { call: { provider: input.provider, forwardedFrom: input.forwardedFrom, ...(input.providerCallId ? { providerCallId: input.providerCallId } : {}) } } : {}) });
  if (fallback.action !== "forward" || !E164.test(fallback.to) || fallback.to === input.e164 || fallback.to === input.forwardedFrom) return null;
  return fallback.to;
}

/** Whether calls to this business's number must go unanswered because its trial ended. */
export async function isNumberTrialEnded(context: DomainContext, input: { businessId: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ id: numberTrials.id }).from(numberTrials).where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.status, "ended"))).limit(1))[0];
    return Boolean(row);
  });
}


export type NumberTrialState =
  // No trial to offer. number_country_restricted: the request comes from a
  // country that gets no number at all, so Home offers no plan for one either.
  // number_country_unavailable: we sell no numbers in the country of the
  // browser's time zone. number_country_unknown: the zone names no country.
  | { status: "none"; refusal?: "number_country_restricted" | "number_country_unavailable" | "number_country_unknown" | "number_country_mismatch" }
  // No trial yet, and this workspace can start one. phoneVerified: the owner
  // already verified the mobile the trial needs, so the number search comes next.
  | { status: "available"; phoneVerified: boolean }
  | { status: "active"; e164: string; endsAt: string; daysLeft: number; minutesExhausted: boolean; forwardTo: string | null }
  // Ended, and the number is still ours. The owner sees it as still available, without the release date.
  | { status: "ended"; e164: string }
  | { status: "over" };

export async function verifiedPhone(tx: DatabaseTransaction, input: { userId: string; businessId: string; mobileOnly?: boolean }): Promise<{ phone: string; countryCode: string } | null> {
  // The app role can't read phone_verified_at; the approved attempt below proves the phone, and the claim function checks it again.
  const user = (await tx.select({ phone: users.phone }).from(users).where(eq(users.id, input.userId)).limit(1))[0];
  if (!user?.phone) return null;
  const attempt = (await tx.select({ countryCode: onboardingPhoneVerifications.countryCode }).from(onboardingPhoneVerifications)
    .where(and(eq(onboardingPhoneVerifications.businessId, input.businessId), eq(onboardingPhoneVerifications.userId, input.userId), eq(onboardingPhoneVerifications.phoneE164, user.phone), eq(onboardingPhoneVerifications.status, "approved"), ...(input.mobileOnly ? [eq(onboardingPhoneVerifications.lineType, TRIAL_PHONE_LINE_TYPE)] : [])))
    .orderBy(desc(onboardingPhoneVerifications.approvedAt)).limit(1))[0];
  return attempt ? { phone: user.phone, countryCode: attempt.countryCode.toUpperCase() } : null;
}

/** The line type the carrier's lookup has to report for a phone that backs the host's free trial. */
export const TRIAL_PHONE_LINE_TYPE = "mobile";

/**
 * The mobile that backs the host's free trial: verified by text at the phone
 * step in this workspace, where the carrier's lookup called it a mobile. A
 * phone verified only for SMS alerts had no lookup, so it doesn't count.
 */
export async function trialVerifiedPhone(tx: DatabaseTransaction, input: { userId: string; businessId: string }): Promise<{ phone: string; countryCode: string } | null> {
  return await verifiedPhone(tx, { ...input, mobileOnly: true });
}

/**
 * The keyed trial marks of the person's email and phone, read from their
 * users row in this transaction, or null keys when the deployment has no
 * NUMBER_TRIAL_MARK_SECRET. The app role can't read normalized_email or
 * phone_verified_at: the key trims and lowercases the email as the column
 * does, and the database functions use the phone's key only while the phone
 * is verified.
 */
export async function numberTrialMarkKeysInTransaction(tx: DatabaseTransaction, userId: string, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<NumberTrialMarkKeys> {
  if (!numberTrialMarkSecret(environment)) return NO_NUMBER_TRIAL_MARK_KEYS;
  const [user] = await tx.select({ email: users.email, phone: users.phone }).from(users).where(eq(users.id, userId)).limit(1);
  return numberTrialMarkKeys({ email: user?.email, phone: user?.phone }, environment);
}

/**
 * The keyed marks a trial claim records. A production admin without a usable
 * NUMBER_TRIAL_MARK_SECRET gives no trial, so no new mark keeps only an
 * unsalted hash of the claimer's email and phone. Its startup line names the
 * missing setting.
 */
export async function trialClaimMarkKeysInTransaction(tx: DatabaseTransaction, userId: string, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<NumberTrialMarkKeys> {
  if (environment.NODE_ENV === "production" && !numberTrialMarkSecret(environment)) throw neutralRefusal("trial_not_available");
  return await numberTrialMarkKeysInTransaction(tx, userId, environment);
}

/**
 * Whether the business, the person or their verified phone already had a
 * trial. The database function checks the person's membership again, in a
 * snapshot of its own, so someone removed from the team, or a business
 * deleted, after the request's own check fails there. That is the same
 * refusal, a 403, rather than a server error.
 */
export async function numberTrialUsedInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string }): Promise<boolean> {
  try {
    const keys = await numberTrialMarkKeysInTransaction(tx, input.userId);
    const used = await tx.execute(sql`SELECT app.number_trial_used(${input.businessId}::uuid, ${input.userId}::uuid, ${keys.userKey}::text, ${keys.phoneKey}::text) AS used`);
    return Boolean((used.rows[0] as { used?: boolean } | undefined)?.used);
  } catch (error) {
    if (errorCode(error) === "42501") throw new AuthorizationError();
    throw error;
  }
}

/** Whether the host's free trial and plans are for this business: a cloud business that doesn't pay yet, and never a partner's, which pays its partner. */
export async function offersHostTrialInTransaction(tx: DatabaseTransaction, businessId: string): Promise<boolean> {
  const business = (await tx.select({ deploymentMode: businesses.deploymentMode }).from(businesses).where(eq(businesses.id, businessId)).limit(1))[0];
  if (business?.deploymentMode !== "cloud") return false;
  const entitlement = await loadEntitlement(tx, businessId);
  return !entitlement.live && !entitlement.poolPartnerId;
}

// The workspace checks the number search makes before it offers a trial. The claim itself also
// enforces once per user, phone and network; when it refuses, the number step offers the plans.
// The request's country rules a trial out as the number step's outlook does.
async function trialAvailableInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; numberCountry: string | null; sightingsRefuseTrial: boolean }): Promise<boolean> {
  if (!await offersHostTrialInTransaction(tx, input.businessId)) return false;
  // The account's, the workspace's and the device's first sightings have to agree, in a trial country.
  if (input.sightingsRefuseTrial) return false;
  const number = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
  // The same once-per-workspace, per-user and per-phone rule the claim enforces.
  if (number.length || await numberTrialUsedInTransaction(tx, input)) return false;
  const countries = trialCountries() as string[];
  // An owner who hasn't verified a mobile yet verifies it on the way to the number.
  const verified = await trialVerifiedPhone(tx, input);
  if (verified && !countries.includes(verified.countryCode)) return false;
  // The number is in the country of the browser's time zone, which needs trial numbers, and a verified mobile's number in it.
  if (input.numberCountry !== null && (!countries.includes(input.numberCountry) || (verified && verified.countryCode !== input.numberCountry))) return false;
  return hostTrialCountryRefusal({ ipCountry: input.ipCountry, verifiedCountry: verified?.countryCode ?? null, trialCountries: countries }) === null;
}

/** Why the number step can't offer a trial now. number_country_restricted rules out any number, so it isn't only a trial's refusal. */
export type NumberStepRefusal = "dedicated_number_requires_paid_plan" | "trial_already_used" | "trial_ip_limited" | "trial_device_limited" | "trial_not_available" | "email_verification_required" | "number_country_unknown" | "number_country_mismatch" | NumberCountryRefusal;

export type OnboardingNumberTrialOutlook = {
  /** Whether a mobile must be verified before the number step can offer a trial. */
  verificationNeeded: boolean;
  /**
   * Why the number step can't offer a trial now, so it shows the plans
   * instead. number_country_restricted means no number at all, so it shows
   * no plans either.
   */
  refusal: NumberStepRefusal | null;
};

/** The signed-in person's email and whether they verified it. */
export async function trialEmailInTransaction(tx: DatabaseTransaction, userId: string): Promise<{ email: string; emailVerified: boolean } | null> {
  return (await tx.select({ email: users.email, emailVerified: users.emailVerified }).from(users).where(eq(users.id, userId)).limit(1))[0] ?? null;
}

/**
 * Whether a phone already backed a free trial, in any workspace, including one
 * deleted since, as the claim's per-phone rule reads the trial marks.
 */
export async function numberTrialPhoneUsedInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; phone: string }): Promise<boolean> {
  const { phoneKey } = numberTrialMarkKeys({ phone: input.phone });
  const used = await tx.execute(sql`SELECT app.number_trial_phone_used(${input.businessId}::uuid, ${input.userId}::uuid, ${input.phone}, ${phoneKey}::text) AS used`);
  return Boolean((used.rows[0] as { used?: boolean } | undefined)?.used);
}

/**
 * Whether the dashboard's device cookie started a trial, with a text or
 * without, in the last 30 days, in any workspace, including one deleted
 * since. False without a cookie.
 */
export async function trialDeviceUsedInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; deviceHash?: string | null | undefined }): Promise<boolean> {
  if (!input.deviceHash) return false;
  const device = await tx.execute(sql`SELECT app.number_trial_device_used(${input.businessId}::uuid, ${input.userId}::uuid, ${input.deviceHash}) AS used`);
  return Boolean((device.rows[0] as { used?: boolean } | undefined)?.used);
}

/**
 * The worker's hourly sweep of the trial marks that outlive deleted
 * workspaces and accounts: network and device hashes go after 31 days, and
 * the email hash after 12 months. A mark with a phone hash goes 36 months
 * after its trial started, and one without a phone after 12 months. A
 * device's country sightings go after 12 months. Returns how many marks it
 * deleted.
 */
export async function pruneNumberTrialMarks(context: DomainContext, input: { now?: Date } = {}): Promise<{ deleted: number }> {
  return await withBusinessTransaction(context.db, { actorType: "worker" }, async (tx) => {
    const [row] = (await tx.execute<{ deleted: number }>(sql`select app.prune_number_trial_marks(${(input.now ?? new Date()).toISOString()}::timestamptz) as deleted`)).rows;
    return { deleted: Number(row?.deleted ?? 0) };
  });
}

/**
 * What a direct business can expect from the number step: whether the owner
 * has to verify a mobile first, and, when no trial is possible, the refusal
 * the number search would raise. Every free trial needs a verified email and
 * a mobile verified by text, from the number's country. A trial number is in
 * the country the request comes from, when the deployment trusts one, and a
 * sanctioned country gets no number at all. The claim keeps enforcing every
 * rule itself.
 */
export async function onboardingNumberTrialOutlookInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined; partnerMember?: boolean | undefined }): Promise<OnboardingNumberTrialOutlook> {
  const business = (await tx.select({ deploymentMode: businesses.deploymentMode, timezone: businesses.timezone, partnerId: businesses.partnerId, websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
  if (!business) return { verificationNeeded: false, refusal: null };
  // The number is in the workspace's first-sighted country, and the request's
  // time zone has to be in the account's. The sighting is recorded before any
  // refusal, so a request from a blocked country still counts.
  const locked = numberCountryLocked({ deploymentMode: business.deploymentMode, partnerMember: input.partnerMember === true });
  const sighting = locked ? await sightNumberCountryInTransaction(tx, { userId: input.userId, businessId: input.businessId, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash, trialCountries: trialPhoneCountries() }) : null;
  // The number search refuses the same, on every plan: a sanctioned network
  // anywhere, and a blocked time zone on the cloud. A partner's business still
  // verifies the mobile its calls forward to.
  if (isRestrictedNumberRequest({ ...input, cloud: business.deploymentMode === "cloud" })) return { verificationNeeded: business.deploymentMode === "cloud" && Boolean(business.partnerId), refusal: "number_country_restricted" };
  // A self-hosted install has no host trial; it buys its numbers directly.
  if (business.deploymentMode !== "cloud") return { verificationNeeded: false, refusal: null };
  // A partner's business gets its numbers from its partner, and still verifies
  // the mobile its calls forward to.
  if (business.partnerId) return { verificationNeeded: true, refusal: null };
  const entitlement = await loadEntitlement(tx, input.businessId);
  // A live plan includes a number, so there is no trial to guard.
  if (entitlement.live) return { verificationNeeded: false, refusal: null };
  const number = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
  if (number.length) return { verificationNeeded: false, refusal: null };
  // Where we sell no numbers in that country, the number step offers the way
  // on without one instead.
  if (sighting?.refusal) return { verificationNeeded: false, refusal: sighting.refusal };
  const countries = trialPhoneCountries();
  // When host free trial numbers are disabled, unpaid direct businesses go straight to paid plans with no SMS verification.
  if (countries.length === 0) return { verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" };
  const numberCountry = sighting?.country ?? null;
  const sightingsRefuseTrial = sighting?.trialRefused ?? false;
  // A registration country's trial goes through the same checks, with the carrier's review on top.
  if (numberCountry !== null && !(numberCountries() as string[]).includes(numberCountry) && !numberRegistrationCountries().includes(numberCountry)) return { verificationNeeded: false, refusal: null };
  const email = await trialEmailInTransaction(tx, input.userId);
  if (!email?.emailVerified) return { verificationNeeded: false, refusal: "email_verification_required" };
  if (isDisposableTrialIdentity({ email: email.email, websiteUrl: business.websiteUrl })) return { verificationNeeded: false, refusal: "trial_not_available" };
  // An owner who already verified continues to the number itself, whose
  // country follows the mobile and has to be the one they're in.
  const verified = await trialVerifiedPhone(tx, input);
  if (verified) {
    if (!countries.includes(verified.countryCode)) return { verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" };
    const refusal = hostTrialCountryRefusal({ ipCountry: input.ipCountry, verifiedCountry: verified.countryCode, trialCountries: countries });
    if (refusal || (numberCountry !== null && numberCountry !== verified.countryCode)) return { verificationNeeded: false, refusal: refusal ?? "trial_country_mismatch" };
    if (sightingsRefuseTrial) return { verificationNeeded: false, refusal: "trial_not_available" };
    // The same once-per-account and per-phone rule the claim applies, and a trial with a text is once per device in 30 days too.
    if (await numberTrialUsedInTransaction(tx, input)) return { verificationNeeded: false, refusal: "trial_already_used" };
    return { verificationNeeded: false, refusal: await trialDeviceUsedInTransaction(tx, input) ? "trial_device_limited" : null };
  }
  // The same once-per-workspace, per-user and per-phone rule the claim applies.
  if (await numberTrialUsedInTransaction(tx, input)) return { verificationNeeded: false, refusal: "trial_already_used" };
  if (countries.length === 0) return { verificationNeeded: false, refusal: "trial_not_available" };
  // Someone in a country without trial numbers gets the plans before any search.
  const countryRefusal = hostTrialCountryRefusal({ ipCountry: input.ipCountry, verifiedCountry: null, trialCountries: countries });
  if (countryRefusal) return { verificationNeeded: false, refusal: countryRefusal };
  // A country with numbers but no free trial ones, such as Australia, gets the plans.
  if (numberCountry !== null && !countries.includes(numberCountry)) return { verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" };
  // The account's, the workspace's and the device's first sightings have to agree.
  if (sightingsRefuseTrial) return { verificationNeeded: false, refusal: "trial_not_available" };
  // A device that started a trial in the last 30 days gets the plans before any text.
  if (await trialDeviceUsedInTransaction(tx, input)) return { verificationNeeded: false, refusal: "trial_device_limited" };
  // Every trial needs a mobile verified by text, which the number step asks for before the search.
  return { verificationNeeded: trialNeedsPhoneVerification(), refusal: null };
}

/**
 * Why a free trial number from the business's own carrier registration can't
 * start, or null when it can. It runs the checks every free trial number
 * goes through, before anything reaches the carrier: a verified email, a
 * mobile verified by text in the number's country, the request's and the
 * sightings' country, and once per workspace, person, phone and device. The
 * documents and the carrier's review come on top. Returns a neutral refusal's
 * reason.
 */
export async function registrationTrialRefusalInTransaction(tx: DatabaseTransaction, input: { userId: string; businessId: string; countryCode: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<string | null> {
  if (trialPhoneCountries().length === 0) return "trial_not_available";
  const business = (await tx.select({ websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
  const email = await trialEmailInTransaction(tx, input.userId);
  if (!email?.emailVerified || isDisposableTrialIdentity({ email: email.email, websiteUrl: business?.websiteUrl })) return "trial_not_available";
  const sighting = await sightNumberCountryInTransaction(tx, { userId: input.userId, businessId: input.businessId, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash, trialCountries: trialPhoneCountries() });
  if (sighting.refusal || sighting.trialRefused || sighting.country !== input.countryCode) return "trial_not_available";
  const verified = await trialVerifiedPhone(tx, input);
  if (!verified) return "trial_phone_missing";
  if (verified.countryCode !== input.countryCode) return "phone_country_mismatch";
  if (hostTrialCountryRefusal({ ipCountry: input.ipCountry, verifiedCountry: verified.countryCode, trialCountries: trialPhoneCountries() })) return "trial_country_mismatch";
  if (await numberTrialUsedInTransaction(tx, input)) return "trial_already_used";
  if (await trialDeviceUsedInTransaction(tx, input)) return "trial_device_limited";
  return null;
}

/**
 * The number step's outlook, with whether the person is a partner member and
 * the workspace's first-sighted country, which a locked number step shows.
 */
export async function onboardingNumberTrialOutlook(context: DomainContext, input: { userId: string; businessId: string; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<OnboardingNumberTrialOutlook & { partnerMember: boolean; numberCountry: string | null }> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    const partnerMember = (await requireBusinessMembership(tx, input)).via === "partner";
    const outlook = await onboardingNumberTrialOutlookInTransaction(tx, { ...input, partnerMember });
    // The outlook recorded a locked workspace's country already, so this only reads it.
    const numberCountry = partnerMember ? null : await recordBusinessNumberCountryInTransaction(tx, { userId: input.userId, businessId: input.businessId, country: null });
    return { ...outlook, partnerMember, numberCountry };
  });
}

/**
 * Where the number step sends someone it can't help yet: Home, for a finished
 * workspace that already has a number. A free trial's mobile is verified on
 * the number step itself, so it sends nobody to the phone step.
 */
export async function numberStepRedirect(context: DomainContext, input: { userId: string; businessId: string; finished: boolean }): Promise<"/" | null> {
  return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const number = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
    return number.length && input.finished ? "/" : null;
  });
}

/**
 * The business's trial, or whether it can start one. `ipCountry` is the
 * request's trusted country and `browserTimezone` the dashboard's zone: a
 * trial is offered only where the number step would offer one, and Home says
 * so when no plan gets a number here either.
 */
export async function getNumberTrialState(context: DomainContext, input: { userId: string; businessId: string; now?: Date; ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; deviceHash?: string | null | undefined }): Promise<NumberTrialState> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    const { role, via } = await requireBusinessMembership(tx, input);
    const row = (await tx.select({ status: numberTrials.status, endsAt: numberTrials.endsAt, minutesExhaustedAt: numberTrials.minutesExhaustedAt, verifiedPhone: numberTrials.verifiedPhone, e164: phoneNumbers.e164, numberStatus: phoneNumbers.status, transferNumber: agents.transferNumber })
      .from(numberTrials)
      .leftJoin(phoneNumbers, eq(phoneNumbers.id, numberTrials.phoneNumberId))
      .leftJoin(agents, defaultAgentOf(numberTrials.businessId))
      .where(and(eq(numberTrials.businessId, input.businessId), inArray(numberTrials.status, ["active", "ended", "released"])))
      .limit(1))[0];
    // Only admins can search and claim numbers, so only they see the offer.
    if (!row) {
      // A cloud business's team gets numbers only in the workspace's
      // first-sighted country (numberCountryLocked), and only from the
      // account's own first-sighted country. The sighting is recorded before
      // any refusal.
      const business = (await tx.select({ deploymentMode: businesses.deploymentMode }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1))[0];
      const locked = numberCountryLocked({ deploymentMode: business?.deploymentMode, partnerMember: via === "partner" });
      const sighting = locked ? await sightNumberCountryInTransaction(tx, { userId: input.userId, businessId: input.businessId, browserTimezone: input.browserTimezone, deviceHash: input.deviceHash, trialCountries: trialCountries() }) : null;
      if (isRestrictedNumberRequest({ ...input, cloud: business?.deploymentMode === "cloud" })) return { status: "none", refusal: "number_country_restricted" };
      if (sighting?.refusal) return { status: "none", refusal: sighting.refusal };
      const numberCountry = sighting?.country ?? null;
      const sightingsRefuseTrial = sighting?.trialRefused ?? false;
      if (numberCountry !== null && !(numberCountries() as string[]).includes(numberCountry)) return { status: "none", refusal: "number_country_unavailable" };
      if (!hasMinimumRole(role, "business_admin") || !await trialAvailableInTransaction(tx, { ...input, numberCountry, sightingsRefuseTrial })) return { status: "none" };
      return { status: "available", phoneVerified: Boolean(await trialVerifiedPhone(tx, input)) };
    }
    if (row.status === "active" && row.e164 && row.endsAt) {
      return { status: "active", e164: row.e164, endsAt: row.endsAt.toISOString(), daysLeft: Math.max(1, Math.ceil((row.endsAt.getTime() - now.getTime()) / 86_400_000)), minutesExhausted: Boolean(row.minutesExhaustedAt), forwardTo: row.minutesExhaustedAt ? row.transferNumber?.trim() || row.verifiedPhone : null };
    }
    if (row.status === "ended" && row.e164 && row.numberStatus === "active") return { status: "ended", e164: row.e164 };
    return { status: "over" };
  });
}

/**
 * The hourly check for one business: ends a trial at the end of its 14th day,
 * queues the day 10, day 13 and day 15 emails, and closes a trial whose number
 * was released.
 */
export async function sweepNumberTrial(context: DomainContext, input: { businessId: string; now?: Date }): Promise<{ ended: boolean; emails: TrialEmail[] }> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const trial = (await tx.select({ id: numberTrials.id, status: numberTrials.status, endsAt: numberTrials.endsAt, emailsSent: numberTrials.emailsSent, phoneNumberId: numberTrials.phoneNumberId, numberStatus: phoneNumbers.status, timezone: businesses.timezone })
      .from(numberTrials)
      .innerJoin(businesses, eq(businesses.id, numberTrials.businessId))
      .leftJoin(phoneNumbers, eq(phoneNumbers.id, numberTrials.phoneNumberId))
      .where(and(eq(numberTrials.businessId, input.businessId), inArray(numberTrials.status, ["active", "ended"])))
      .limit(1))[0];
    if (!trial?.endsAt) return { ended: false, emails: [] };
    if (trial.numberStatus !== "active") {
      await tx.update(numberTrials).set({ status: "released", updatedAt: now }).where(eq(numberTrials.id, trial.id));
      return { ended: false, emails: [] };
    }
    let ended = false;
    if (trial.status === "active" && now >= trial.endsAt) {
      await tx.update(numberTrials).set({ status: "ended", updatedAt: now }).where(and(eq(numberTrials.id, trial.id), eq(numberTrials.status, "active")));
      if (trial.phoneNumberId) await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: trial.phoneNumberId, mode: "fallback" });
      ended = true;
    }
    const emails: TrialEmail[] = [];
    const sent = trial.emailsSent ?? {};
    const due: Array<Exclude<TrialEmail, "minutes_out">> = trial.status === "active" && !ended ? ["day10", "day13"] : ["ended"];
    // Only the latest due reminder goes out: an owner who signs up late in the
    // window gets one email, not a backlog.
    const latest = due.filter((email) => !sent[email] && now >= numberTrialEmailDueAt(email, trial.endsAt!, trial.timezone)).at(-1);
    if (latest && await queueTrialEmail(tx, { businessId: input.businessId, trialId: trial.id, email: latest, now })) emails.push(latest);
    return { ended, emails };
  });
}

/**
 * Queues one trial email to the owner, once per trial. The worker renders the
 * copy in the owner's language. A partner's business never gets one. Returns
 * whether it queued the email.
 */
async function queueTrialEmail(tx: DatabaseTransaction, input: { businessId: string; trialId: string; email: TrialEmail; now: Date }): Promise<boolean> {
  if (!await businessGetsHostEmails(tx, input.businessId)) return false;
  const claimed = await tx.update(numberTrials)
    .set({ emailsSent: sql`${numberTrials.emailsSent} || jsonb_build_object(${input.email}::text, ${input.now.toISOString()}::text)`, updatedAt: input.now })
    .where(and(eq(numberTrials.id, input.trialId), sql`(${numberTrials.emailsSent} ->> ${input.email}) IS NULL`))
    .returning({ id: numberTrials.id });
  if (!claimed.length) return false;
  await enqueueOutbox(tx, {
    topic: "numberTrial.sendEmail",
    businessId: input.businessId,
    aggregateType: "number_trial",
    aggregateId: input.trialId,
    dedupeKey: `number-trial:${input.trialId}:email:${input.email}`,
    payload: { trialId: input.trialId, email: input.email },
  });
  await postTrialNotification(tx, input);
  return true;
}

/** The bell's item for a trial email: the same moment, once per trial, with the earlier reminder cleared. */
async function postTrialNotification(tx: DatabaseTransaction, input: { businessId: string; trialId: string; email: TrialEmail; now: Date }): Promise<void> {
  const { businessId, trialId, now } = input;
  const ending = (days: number) => `trial_ending:${trialId}:${days}`;
  if (input.email === "day10") {
    await postBusinessNotificationInTransaction(tx, { businessId, kind: "trial_ending", key: ending(4), params: { days: 4 }, now });
  } else if (input.email === "day13") {
    await resolveBusinessNotificationsInTransaction(tx, { businessId, keys: [ending(4)], now });
    await postBusinessNotificationInTransaction(tx, { businessId, kind: "trial_ending", key: ending(1), params: { days: 1 }, now });
  } else if (input.email === "ended") {
    await resolveBusinessNotificationsInTransaction(tx, { businessId, keys: [ending(4), ending(1)], now });
    await postBusinessNotificationInTransaction(tx, { businessId, kind: "trial_ended", key: `trial_ended:${trialId}`, now });
  } else {
    await postBusinessNotificationInTransaction(tx, { businessId, kind: "trial_minutes_used_up", key: `trial_minutes_used_up:${trialId}`, now });
  }
}

export type NumberTrialEmailContent = {
  email: TrialEmail;
  to: string;
  locale: InterfaceLocale;
  firstName: string;
  businessName: string;
  trialNumber: string;
  forwardTo: string | null;
  endsAt: Date | null;
  timezone: string;
  /** Phone calls the agent answered since the trial started. */
  callsAnswered: number;
};

/** The facts a trial email needs, read by the worker when it sends one. Null when the trial or its owner is gone, or it's a partner's business. */
export async function loadNumberTrialEmail(context: DomainContext, input: { businessId: string; trialId: string; email: TrialEmail }): Promise<NumberTrialEmailContent | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    if (!await businessGetsHostEmails(tx, input.businessId)) return null;
    const trial = (await tx.select({ e164: phoneNumbers.e164, verifiedPhone: numberTrials.verifiedPhone, transferNumber: agents.transferNumber, status: numberTrials.status, startedAt: numberTrials.startedAt, endsAt: numberTrials.endsAt, timezone: businesses.timezone })
      .from(numberTrials)
      .innerJoin(phoneNumbers, eq(phoneNumbers.id, numberTrials.phoneNumberId))
      .innerJoin(businesses, eq(businesses.id, numberTrials.businessId))
      .leftJoin(agents, defaultAgentOf(numberTrials.businessId))
      .where(and(eq(numberTrials.id, input.trialId), eq(numberTrials.businessId, input.businessId)))
      .limit(1))[0];
    // An owner who paid in the meantime doesn't need a reminder.
    if (!trial || trial.status === "converted") return null;
    const owner = (await tx.execute<{ email: string; name: string | null; preferred_locale: string; business_name: string }>(sql`select email, name, preferred_locale, business_name from app.resolve_business_owner_contact(${input.businessId}::uuid)`)).rows[0];
    if (!owner) return null;
    const answered = trial.startedAt
      ? (await tx.select({ count: sql<number>`count(*)::int` }).from(calls).where(and(eq(calls.businessId, input.businessId), eq(calls.billingExcluded, false), ne(calls.transport, "web_voice"), inArray(calls.status, ["completed", "transferred"]), gte(calls.startedAt, trial.startedAt))))[0]?.count ?? 0
      : 0;
    return {
      email: input.email,
      to: owner.email,
      locale: normalizeInterfaceLocale(owner.preferred_locale) ?? "en",
      firstName: greetingName(owner.name, owner.email),
      businessName: owner.business_name,
      trialNumber: trial.e164,
      forwardTo: input.email === "minutes_out" ? trial.transferNumber?.trim() || trial.verifiedPhone : null,
      endsAt: trial.endsAt,
      timezone: trial.timezone,
      callsAnswered: answered,
    };
  });
}

/**
 * An owner in a country without numbers asks to hear when numbers arrive
 * there. That's the host contacting them, so a partner's business, which
 * gets its numbers from its partner, can't join.
 */
export async function joinNumberWaitlist(context: DomainContext, input: { userId: string; businessId: string; countryCode: string }): Promise<void> {
  const countryCode = input.countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) throw Object.assign(new Error("Pick a country."), { status: 400, code: "country_invalid" });
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (!await businessGetsHostEmails(tx, input.businessId)) throw Object.assign(new Error("This business gets its phone numbers from its partner."), { status: 409, code: "partner_business" });
    await tx.insert(numberWaitlist).values({ businessId: input.businessId, userId: input.userId, countryCode }).onConflictDoNothing({ target: [numberWaitlist.businessId, numberWaitlist.countryCode] });
  });
}
