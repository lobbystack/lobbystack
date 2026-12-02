import { createHash, timingSafeEqual } from "node:crypto";

import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";

import { agentOrDefaultOf, agents, appointmentChangeVerifications, appointments, auditLogs, businesses, contacts, enqueueOutbox, services, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { canTextNumber, normalizeAppointmentChangePolicy, normalizeInterfaceLocale, type AppointmentChangeVerificationMode, type InterfaceLocale } from "@lobbystack/shared";

import { appointmentTimesMatch, serviceNamesMatch, substantiveServiceNameFactMatches } from "./appointmentFacts";
import { checkContactPasscodeInTransaction, contactPasscodeUsableInTransaction } from "./contactPasscodes";
import { smsConsentOnFile, type SmsConsentOnFile } from "./contactSmsConsent";
import { smsOptInConfirmationInTransaction, type SmsOptInConfirmation } from "./notifications";
import { countSmsCodeSend } from "./smsCodeLimits";
import { resolveSmsSender } from "./smsSender";

import type { DomainContext } from "./context";
import { VERIFICATION_CODE_TTL_MS, newVerificationCode, verificationCodeSecret } from "./verificationCode";

const OTP_TTL_MS = VERIFICATION_CODE_TTL_MS;
const OTP_MAX_ATTEMPTS = 5;
/** Codes one change may text the caller: the first and two resends. */
export const OTP_MAX_SENDS = 3;
/** Codes one caller's number may get from a business in a day, across changes and calls. */
export const OTP_SENDS_PER_PHONE_DAY = 5;
const DAY_MS = 24 * 60 * 60_000;
const OTP_SEND_LEASE_MS = 5 * 60_000;
// Tries at the keypad PIN for one change. Wrong PINs also count toward the
// contact's lock, which holds across calls.
const PASSCODE_MAX_ATTEMPTS = 3;

function hashOtp(code: string): string {
  return createHash("sha256").update(`${verificationCodeSecret()}:${code}`).digest("hex");
}

function matchesOtp(expectedHash: string, code: string): boolean {
  const actual = Buffer.from(hashOtp(code), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function auditAppointmentChange(tx: DatabaseTransaction, input: { businessId: string; appointmentId: string; verificationId?: string; eventType: string; payload?: Record<string, unknown> }): Promise<void> {
  await tx.insert(auditLogs).values({ businessId: input.businessId, eventType: input.eventType, entityType: "appointment_change", entityId: input.appointmentId, payload: { ...(input.verificationId ? { verificationId: input.verificationId } : {}), ...(input.payload ?? {}) } });
}

export async function createAppointmentChangeVerification(
  context: DomainContext,
  input: { businessId: string; agentId?: string; appointmentId?: string; callerPhone: string; callId?: string; action: "cancel" | "reschedule"; appointmentStartsAt?: string; serviceName?: string },
): Promise<{ verificationId: string; appointmentId: string; contactId: string; status: string; expiresAt: string; smsConsent: SmsConsentOnFile; notes: string | null } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const profile = (await tx.select({ policy: agents.appointmentChangePolicy }).from(agents).where(agentOrDefaultOf(input.businessId, input.agentId)).orderBy(asc(agents.isDefault)).limit(1))[0];
    const policy = normalizeAppointmentChangePolicy(profile?.policy);
    if (!policy.enabled || policy.verificationMode === "operator_only" || (input.action === "cancel" ? !policy.allowCancel : !policy.allowReschedule)) return null;
    if (!input.appointmentStartsAt?.trim() && !input.serviceName?.trim()) return null;
    // The caller's number and the appointment's time or service identify the
    // appointment. The name doesn't: speech recognition spells the same name
    // differently from call to call, so it can't block a change.
    const now = new Date();
    const candidates = await tx.select({ id: appointments.id, contactId: appointments.contactId, startsAt: appointments.startsAt, timezone: appointments.timezone, serviceName: services.name, serviceSlug: services.slug, localizedNames: services.localizedNames, smsConsentStatus: contacts.smsConsentStatus, operatorBlockedAt: contacts.operatorBlockedAt, notes: appointments.notes }).from(appointments)
      .innerJoin(contacts, and(eq(contacts.id, appointments.contactId), eq(contacts.businessId, input.businessId)))
      .innerJoin(services, and(eq(services.id, appointments.serviceId), eq(services.businessId, input.businessId)))
      // A past appointment can't be cancelled or moved, and would make a repeat customer's service ambiguous.
      .where(and(input.appointmentId ? eq(appointments.id, input.appointmentId) : undefined, eq(appointments.businessId, input.businessId), eq(contacts.phone, input.callerPhone), eq(appointments.status, "confirmed"), gt(appointments.startsAt, now)));
    const matches = candidates.filter((row) => {
      const service = { name: row.serviceName, slug: row.serviceSlug, localizedNames: row.localizedNames };
      return (!input.appointmentStartsAt?.trim() || appointmentTimesMatch({ startsAt: row.startsAt.toISOString(), timezone: row.timezone }, input.appointmentStartsAt))
        && (!input.serviceName?.trim() || (input.appointmentId ? serviceNamesMatch : substantiveServiceNameFactMatches)(service, input.serviceName));
    });
    if (matches.length !== 1) return null;
    const appointment = matches[0]!;
    let status = policy.verificationMode === "otp_required" ? "otp_pending" : "facts_verified";
    let expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    if (policy.verificationMode === "passcode_required") {
      // A PIN accepted for this appointment counts until it expires, but only
      // on the call it was typed on: verifying again, or for the other change,
      // doesn't ask for it twice. A later call from the same number, which a
      // spoofed caller ID can make, types it again.
      const accepted = input.callId ? (await tx.select({ id: appointmentChangeVerifications.id, action: appointmentChangeVerifications.action, expiresAt: appointmentChangeVerifications.expiresAt }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.appointmentId, appointment.id), eq(appointmentChangeVerifications.callerPhone, input.callerPhone), eq(appointmentChangeVerifications.callId, input.callId), eq(appointmentChangeVerifications.status, "passcode_verified"), gt(appointmentChangeVerifications.expiresAt, now))).orderBy(desc(appointmentChangeVerifications.createdAt)).limit(1))[0] : undefined;
      if (accepted?.action === input.action) return { verificationId: accepted.id, appointmentId: appointment.id, contactId: appointment.contactId, status: "passcode_verified", expiresAt: accepted.expiresAt.toISOString(), smsConsent: smsConsentOnFile(appointment), notes: appointment.notes };
      if (accepted) {
        status = "passcode_verified";
        expiresAt = accepted.expiresAt;
      } else {
        // A contact without a PIN, or whose PIN is locked, can't verify on a call.
        const passcode = await contactPasscodeUsableInTransaction(tx, { businessId: input.businessId, contactId: appointment.contactId });
        status = passcode === "usable" ? "passcode_pending" : `passcode_${passcode}`;
      }
    }
    await tx.update(appointmentChangeVerifications).set({ status: "superseded", updatedAt: now }).where(and(eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.appointmentId, appointment.id), eq(appointmentChangeVerifications.callerPhone, input.callerPhone), inArray(appointmentChangeVerifications.status, ["pending", "facts_verified", "otp_verified", "otp_pending", "otp_queued", "otp_sent", "passcode_pending", "passcode_verified"])));
    const [verification] = await tx.insert(appointmentChangeVerifications).values({ businessId: input.businessId, appointmentId: appointment.id, contactId: appointment.contactId, callerPhone: input.callerPhone, callId: input.callId ?? null, action: input.action, status, expiresAt, attemptCount: 0 }).returning({ id: appointmentChangeVerifications.id });
    if (!verification) throw new Error("Appointment change verification could not be created.");
    await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: appointment.id, verificationId: verification.id, eventType: "appointment_change.verification_created", payload: { action: input.action, ...(status.startsWith("passcode_") ? { status } : {}) } });
    return { verificationId: verification.id, appointmentId: appointment.id, contactId: appointment.contactId, status, expiresAt: expiresAt.toISOString(), smsConsent: smsConsentOnFile(appointment), notes: appointment.notes };
  });
}

/**
 * Texts the caller a code for the change. A code already on its way isn't
 * sent again. Each change sends at most OTP_MAX_SENDS codes, a caller's
 * number gets at most OTP_SENDS_PER_PHONE_DAY a day from the business, and
 * every code counts toward countSmsCodeSend's limits.
 */
export async function issueAppointmentChangeOtp(
  context: DomainContext,
  input: { businessId: string; verificationId: string },
): Promise<{ ok: true; status: string; verificationId: string; otpPhone: string } | { ok: false; status: string; reason: string }> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const current = (await tx.select({ id: appointmentChangeVerifications.id, appointmentId: appointmentChangeVerifications.appointmentId, callerPhone: appointmentChangeVerifications.callerPhone, status: appointmentChangeVerifications.status, expiresAt: appointmentChangeVerifications.expiresAt, attemptCount: appointmentChangeVerifications.attemptCount, otpSendCount: appointmentChangeVerifications.otpSendCount }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId))).limit(1))[0];
    const now = new Date();
    if (!current) return { ok: false, status: "missing", reason: "The verification session was not found." };
    if (current.expiresAt <= now || ["expired", "superseded", "used", "failed"].includes(current.status)) {
      await tx.update(appointmentChangeVerifications).set({ status: "expired", updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType: "appointment_change.verification_expired" });
      return { ok: false, status: "expired", reason: "The verification session has expired." };
    }
    if (current.attemptCount >= OTP_MAX_ATTEMPTS) return { ok: false, status: "failed", reason: "Too many verification attempts." };
    if (current.status.startsWith("passcode_")) return { ok: false, status: current.status, reason: "This change needs the caller's keypad PIN, not a texted code." };
    // A code that's queued or sending is on its way, and a new one would replace it unseen.
    if (current.status === "otp_queued" || current.status === "otp_sending") return { ok: true, status: current.status, verificationId: current.id, otpPhone: current.callerPhone };
    if (current.status !== "otp_pending" && current.status !== "otp_sent") return { ok: false, status: current.status, reason: "This change doesn't need a texted code." };
    if (current.otpSendCount >= OTP_MAX_SENDS) return { ok: false, status: "send_limit", reason: "This change has been sent as many codes as it can." };
    // The code comes from the number that sends the business's other texts.
    // A toll-free sender can't reach a number outside North America, and a
    // caller who texted STOP to it gets nothing from it.
    const sender = await resolveSmsSender(tx, input.businessId);
    if (!sender) return { ok: false, status: "unavailable", reason: "SMS delivery is not configured for this business." };
    const contact = (await tx.select({ smsConsentStatus: contacts.smsConsentStatus }).from(appointmentChangeVerifications).innerJoin(contacts, and(eq(contacts.id, appointmentChangeVerifications.contactId), eq(contacts.businessId, input.businessId))).where(eq(appointmentChangeVerifications.id, current.id)).limit(1))[0];
    if (!canTextNumber(sender, current.callerPhone) || contact?.smsConsentStatus === "opted_out") return { ok: false, status: "unavailable", reason: "The business can't text this caller's number." };
    // Serializes sends to the number, so two at once can't both pass the daily limit.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`appointment-change-otp:${input.businessId}:${current.callerPhone}`}))`);
    const sentToday = (await tx.select({ sent: sql<number>`coalesce(sum(${appointmentChangeVerifications.otpSendCount}), 0)::int` }).from(appointmentChangeVerifications)
      .where(and(eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.callerPhone, current.callerPhone), gt(appointmentChangeVerifications.createdAt, new Date(now.getTime() - DAY_MS)))))[0]?.sent ?? 0;
    if (sentToday >= OTP_SENDS_PER_PHONE_DAY) return { ok: false, status: "send_limit", reason: "This number has been sent as many codes as it can today." };
    if (await countSmsCodeSend(context, { businessId: input.businessId })) return { ok: false, status: "unavailable", reason: "Codes can't be sent right now." };
    const code = newVerificationCode();
    const [queued] = await tx.update(appointmentChangeVerifications).set({ codeHash: hashOtp(code), status: "otp_queued", otpSendCount: sql`${appointmentChangeVerifications.otpSendCount} + 1`, expiresAt: new Date(now.getTime() + OTP_TTL_MS), updatedAt: now })
      .where(and(eq(appointmentChangeVerifications.id, current.id), inArray(appointmentChangeVerifications.status, ["otp_pending", "otp_sent"]), lt(appointmentChangeVerifications.otpSendCount, OTP_MAX_SENDS)))
      .returning({ id: appointmentChangeVerifications.id });
    if (!queued) return { ok: false, status: "unavailable", reason: "The code couldn't be queued." };
    await enqueueOutbox(tx, { topic: "appointment.sendChangeOtp", businessId: input.businessId, aggregateType: "appointment_change_verification", aggregateId: current.id, dedupeKey: `appointment-change-otp:${current.id}:${now.getTime()}`, payload: { verificationId: current.id, code, to: current.callerPhone, from: sender } });
    await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType: "appointment_change.otp_queued" });
    return { ok: true, status: "otp_queued", verificationId: current.id, otpPhone: current.callerPhone };
  });
}

export async function claimAppointmentChangeOtp(
  context: DomainContext,
  input: { businessId: string; verificationId: string },
): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const staleBefore = new Date(Date.now() - OTP_SEND_LEASE_MS);
    const rows = await tx.update(appointmentChangeVerifications).set({ status: "otp_sending", updatedAt: new Date() }).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), or(eq(appointmentChangeVerifications.status, "otp_queued"), and(eq(appointmentChangeVerifications.status, "otp_sending"), lt(appointmentChangeVerifications.updatedAt, staleBefore))))).returning({ id: appointmentChangeVerifications.id });
    if (rows.length > 0) {
      const row = (await tx.select({ appointmentId: appointmentChangeVerifications.appointmentId }).from(appointmentChangeVerifications).where(eq(appointmentChangeVerifications.id, input.verificationId)).limit(1))[0];
      if (row) await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: row.appointmentId, verificationId: input.verificationId, eventType: "appointment_change.otp_send_claimed" });
    }
    return rows.length > 0;
  });
}

export async function loadAppointmentChangeOtpTarget(
  context: DomainContext,
  input: { businessId: string; verificationId: string; to: string; from: string; code: string },
): Promise<{ to: string; from: string; code: string; businessName: string; locale: InterfaceLocale; optIn?: SmsOptInConfirmation } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ id: appointmentChangeVerifications.id, expiresAt: appointmentChangeVerifications.expiresAt, status: appointmentChangeVerifications.status, contactId: appointmentChangeVerifications.contactId, contactLocale: contacts.preferredLocale, businessName: businesses.name, defaultLocale: businesses.defaultLocale })
      .from(appointmentChangeVerifications)
      .innerJoin(businesses, eq(businesses.id, appointmentChangeVerifications.businessId))
      .leftJoin(contacts, and(eq(contacts.id, appointmentChangeVerifications.contactId), eq(contacts.businessId, appointmentChangeVerifications.businessId)))
      .where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.callerPhone, input.to), eq(appointmentChangeVerifications.status, "otp_sending"))).limit(1))[0];
    if (!row || row.expiresAt <= new Date()) return null;
    // The code names the business, in the caller's language. A caller who
    // agreed to texts and hasn't had one yet gets the opt-in confirmation first.
    const optIn = await smsOptInConfirmationInTransaction(tx, { businessId: input.businessId, contactId: row.contactId });
    return { to: input.to, from: input.from, code: input.code, businessName: row.businessName, locale: normalizeInterfaceLocale(row.contactLocale ?? row.defaultLocale) ?? "en", ...(optIn ? { optIn } : {}) };
  });
}

/** When another run holds this code's send, the time its lease ends and it may be claimed again. */
export async function appointmentChangeOtpLeaseEndsAt(context: DomainContext, input: { businessId: string; verificationId: string }): Promise<Date | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ updatedAt: appointmentChangeVerifications.updatedAt }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.status, "otp_sending"))).limit(1))[0];
    return row ? new Date(row.updatedAt.getTime() + OTP_SEND_LEASE_MS) : null;
  });
}

export async function markAppointmentChangeOtpSent(
  context: DomainContext,
  input: { businessId: string; verificationId: string },
): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const rows = await tx.update(appointmentChangeVerifications).set({ status: "otp_sent", updatedAt: new Date() }).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.status, "otp_sending"))).returning({ id: appointmentChangeVerifications.id });
    if (rows.length > 0) {
      const row = (await tx.select({ appointmentId: appointmentChangeVerifications.appointmentId }).from(appointmentChangeVerifications).where(eq(appointmentChangeVerifications.id, input.verificationId)).limit(1))[0];
      if (row) await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: row.appointmentId, verificationId: input.verificationId, eventType: "appointment_change.otp_sent" });
    }
    return rows.length > 0;
  });
}

export async function releaseAppointmentChangeOtp(
  context: DomainContext,
  input: { businessId: string; verificationId: string },
): Promise<void> {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.update(appointmentChangeVerifications).set({ status: "otp_queued", updatedAt: new Date() }).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.status, "otp_sending"))).returning({ appointmentId: appointmentChangeVerifications.appointmentId });
    if (row) await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: row.appointmentId, verificationId: input.verificationId, eventType: "appointment_change.otp_delivery_failed" });
  });
}

export async function verifyAppointmentChangeOtp(
  context: DomainContext,
  input: { businessId: string; verificationId: string; code: string },
): Promise<{ ok: boolean; status: string; verificationId: string; reason?: string; smsConsent?: SmsConsentOnFile }> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const current = (await tx.select({ id: appointmentChangeVerifications.id, appointmentId: appointmentChangeVerifications.appointmentId, contactId: appointmentChangeVerifications.contactId, action: appointmentChangeVerifications.action, status: appointmentChangeVerifications.status, codeHash: appointmentChangeVerifications.codeHash, expiresAt: appointmentChangeVerifications.expiresAt, attemptCount: appointmentChangeVerifications.attemptCount }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId))).limit(1))[0];
    if (!current) return { ok: false, status: "missing", verificationId: input.verificationId, reason: "The verification session was not found." };
    const now = new Date();
    if (current.expiresAt <= now || ["expired", "superseded", "used"].includes(current.status)) {
      await tx.update(appointmentChangeVerifications).set({ status: "expired", updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType: "appointment_change.verification_expired" });
      return { ok: false, status: "expired", verificationId: current.id, reason: "The verification session has expired." };
    }
    if (current.attemptCount >= OTP_MAX_ATTEMPTS) return { ok: false, status: "failed", verificationId: current.id, reason: "Too many verification attempts." };
    if (current.status === "otp_pending" || current.status === "otp_queued" || current.status === "otp_sending" || current.status === "failed" || !current.codeHash) return { ok: false, status: current.status, verificationId: current.id, reason: "A verification code has not been sent yet." };
    if (!matchesOtp(current.codeHash, input.code.trim())) {
      const attemptCount = current.attemptCount + 1;
      await tx.update(appointmentChangeVerifications).set({ attemptCount, status: attemptCount >= OTP_MAX_ATTEMPTS ? "failed" : "otp_sent", updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType: attemptCount >= OTP_MAX_ATTEMPTS ? "appointment_change.otp_locked" : "appointment_change.otp_rejected", payload: { attemptCount } });
      return { ok: false, status: attemptCount >= OTP_MAX_ATTEMPTS ? "failed" : "otp_sent", verificationId: current.id, reason: "The verification code is invalid." };
    }
    await tx.update(appointmentChangeVerifications).set({ status: "otp_verified", attemptCount: current.attemptCount + 1, updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
    await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType: "appointment_change.otp_verified" });
    if (current.action !== "cancel") return { ok: true, status: "otp_verified", verificationId: current.id };
    // Verified now, so the agent may learn whether the caller gets a cancellation text.
    const contact = (await tx.select({ smsConsentStatus: contacts.smsConsentStatus, operatorBlockedAt: contacts.operatorBlockedAt }).from(contacts).where(and(eq(contacts.id, current.contactId), eq(contacts.businessId, input.businessId))).limit(1))[0];
    return { ok: true, status: "otp_verified", verificationId: current.id, smsConsent: smsConsentOnFile(contact) };
  });
}

/**
 * Checks a PIN the caller typed on the keypad for a passcode_pending change.
 * Each change allows PASSCODE_MAX_ATTEMPTS tries, and wrong PINs also count
 * toward the contact's lock. Once the PIN matches, a cancellation's result says
 * whether the caller gets texts, as verifyAppointmentChangeOtp does.
 */
export async function verifyAppointmentChangePasscode(
  context: DomainContext,
  input: { businessId: string; verificationId: string; passcode: string },
): Promise<{ ok: boolean; status: string; verificationId: string; appointmentId?: string; action?: string; attemptsLeft?: number; reason?: string; smsConsent?: SmsConsentOnFile }> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const current = (await tx.select({ id: appointmentChangeVerifications.id, appointmentId: appointmentChangeVerifications.appointmentId, contactId: appointmentChangeVerifications.contactId, action: appointmentChangeVerifications.action, status: appointmentChangeVerifications.status, expiresAt: appointmentChangeVerifications.expiresAt, attemptCount: appointmentChangeVerifications.attemptCount }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId))).limit(1).for("update"))[0];
    if (!current) return { ok: false, status: "missing", verificationId: input.verificationId, reason: "The verification session was not found." };
    const now = new Date();
    const change = { verificationId: current.id, appointmentId: current.appointmentId, action: current.action };
    const audit = (eventType: string, payload?: Record<string, unknown>) => auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: current.appointmentId, verificationId: current.id, eventType, ...(payload ? { payload } : {}) });
    if (current.expiresAt <= now || ["expired", "superseded", "used"].includes(current.status)) {
      await tx.update(appointmentChangeVerifications).set({ status: "expired", updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await audit("appointment_change.verification_expired");
      return { ok: false, status: "expired", ...change, reason: "The verification session has expired. Verify the appointment again." };
    }
    if (current.status === "passcode_verified") return { ok: true, status: "passcode_verified", ...change };
    if (current.status !== "passcode_pending") return { ok: false, status: current.status, ...change, reason: "This change doesn't take a keypad PIN." };
    const checked = await checkContactPasscodeInTransaction(tx, { businessId: input.businessId, contactId: current.contactId, passcode: input.passcode });
    const attemptCount = current.attemptCount + 1;
    if (checked.status === "missing" || (checked.status === "locked" && !checked.justLocked)) {
      const status = `passcode_${checked.status}`;
      await tx.update(appointmentChangeVerifications).set({ status, updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await audit(`appointment_change.${status}`);
      return { ok: false, status, ...change, reason: checked.status === "missing" ? "The caller has no keypad PIN, so the change can't be verified on this call." : "The caller's keypad PIN is locked after too many wrong tries, so the change can't be verified on this call. Someone at the business can set a new PIN." };
    }
    if (checked.status === "locked") {
      await tx.update(appointmentChangeVerifications).set({ status: "passcode_locked", attemptCount, updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await audit("appointment_change.passcode_locked", { attemptCount });
      return { ok: false, status: "passcode_locked", ...change, reason: "The PIN didn't match, and too many wrong tries locked it, so the change can't be verified on this call. Someone at the business can set a new PIN." };
    }
    if (checked.status === "rejected") {
      const status = attemptCount >= PASSCODE_MAX_ATTEMPTS ? "failed" : "passcode_pending";
      await tx.update(appointmentChangeVerifications).set({ status, attemptCount, updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
      await audit("appointment_change.passcode_rejected", { attemptCount });
      return status === "failed"
        ? { ok: false, status, ...change, attemptsLeft: 0, reason: "The PIN didn't match, and there are no tries left on this call." }
        : { ok: false, status, ...change, attemptsLeft: PASSCODE_MAX_ATTEMPTS - attemptCount, reason: "The PIN didn't match." };
    }
    await tx.update(appointmentChangeVerifications).set({ status: "passcode_verified", attemptCount, updatedAt: now }).where(eq(appointmentChangeVerifications.id, current.id));
    await audit("appointment_change.passcode_verified");
    if (current.action !== "cancel") return { ok: true, status: "passcode_verified", ...change };
    // Verified now, so the agent may learn whether the caller gets a cancellation text.
    const contact = (await tx.select({ smsConsentStatus: contacts.smsConsentStatus, operatorBlockedAt: contacts.operatorBlockedAt }).from(contacts).where(and(eq(contacts.id, current.contactId), eq(contacts.businessId, input.businessId))).limit(1))[0];
    return { ok: true, status: "passcode_verified", ...change, smsConsent: smsConsentOnFile(contact) };
  });
}

// The verifications each mode accepts. A stricter check passes a looser mode,
// so a change verified before the business switched modes still goes through.
const VERIFIED_STATUSES: Record<AppointmentChangeVerificationMode, string[]> = {
  phone_match_and_facts: ["facts_verified", "otp_verified", "passcode_verified"],
  otp_required: ["otp_verified"],
  passcode_required: ["passcode_verified"],
  operator_only: [],
};

export async function consumeAppointmentChangeVerificationInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; agentId?: string | undefined; verificationId: string; appointmentId: string; callerPhone: string; action: "cancel" | "reschedule" },
): Promise<boolean> {
  const profile = (await tx.select({ policy: agents.appointmentChangePolicy }).from(agents).where(agentOrDefaultOf(input.businessId, input.agentId)).orderBy(asc(agents.isDefault)).limit(1).for("share"))[0];
  const policy = normalizeAppointmentChangePolicy(profile?.policy);
  if (!policy.enabled || policy.verificationMode === "operator_only" || (input.action === "cancel" ? !policy.allowCancel : !policy.allowReschedule)) return false;
  const rows = await tx.update(appointmentChangeVerifications).set({ status: "used", updatedAt: new Date() }).where(and(eq(appointmentChangeVerifications.id, input.verificationId), eq(appointmentChangeVerifications.businessId, input.businessId), eq(appointmentChangeVerifications.appointmentId, input.appointmentId), eq(appointmentChangeVerifications.callerPhone, input.callerPhone), eq(appointmentChangeVerifications.action, input.action), inArray(appointmentChangeVerifications.status, VERIFIED_STATUSES[policy.verificationMode]), gt(appointmentChangeVerifications.expiresAt, new Date()))).returning({ id: appointmentChangeVerifications.id });
  if (rows.length > 0) await auditAppointmentChange(tx, { businessId: input.businessId, appointmentId: input.appointmentId, verificationId: input.verificationId, eventType: "appointment_change.verification_consumed", payload: { action: input.action } });
  return rows.length > 0;
}
