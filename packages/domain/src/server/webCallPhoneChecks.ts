import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

import { and, desc, eq, gt, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";

import { businesses, calls, contacts, conversations, enqueueOutbox, webCallPhoneChecks, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { canTextNumber, normalizeInterfaceLocale, type InterfaceLocale } from "@lobbystack/shared";

import type { DomainContext } from "./context";
import { countSmsCodeSend } from "./smsCodeLimits";
import { resolveSmsSender } from "./smsSender";
import { VERIFICATION_CODE_TTL_MS, verificationCodeSecret } from "./verificationCode";

// A website caller says or types the number to text, so before LobbyStack
// records their yes to texts or texts it, it sends a 4-digit code there and
// the caller reads it back. The limits keep a call, a visitor or a number
// from being used to send many texts. The visitor id comes from the browser,
// so the business's daily limit and the hourly limit across businesses in
// countSmsCodeSend bound a script that makes up visitors.

/** Wrong readings a code takes before it stops working. */
export const WEB_CALL_CODE_MAX_ATTEMPTS = 3;
/** Codes one call may send. */
export const WEB_CALL_CODES_PER_CALL = 3;
/** Codes one website visitor may send in a day, across calls. */
export const WEB_CALL_CODES_PER_VISITOR_DAY = 5;
/** Codes one number may get from a business in a day, whoever asks. */
export const WEB_CALL_CODES_PER_PHONE_DAY = 5;
/** How long a confirmed number counts for the call. */
const CONFIRMED_FOR_MS = 60 * 60_000;
// A worker that died mid-send leaves the row; another takes it after this.
const SEND_LEASE_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

function hashCode(checkId: string, code: string): string {
  return createHmac("sha256", verificationCodeSecret()).update(`web-call-phone:${checkId}:${code}`).digest("hex");
}

/** A uniformly random four-digit code, zero-padded. */
export function newWebCallCode(): string {
  return String(randomInt(0, 10_000)).padStart(4, "0");
}

export type WebCallCodeRequest =
  | { ok: true; checkId: string }
  | { ok: false; reason: "unknown_call" | "cannot_text" | "opted_out" | "too_many_for_call" | "too_many_for_visitor" | "too_many_for_number" | "too_many_for_business" | "unavailable" };

/**
 * Queues a code to the number a website caller gave, on their call. Refuses
 * a number the business can't text or that opted out, and past the limits
 * for the call, the visitor, the number, the business's day and everyone's
 * hour. A new code replaces the call's earlier one for that number.
 */
export async function requestWebCallPhoneCode(context: DomainContext, input: { businessId: string; callId: string; phone: string; now?: Date }): Promise<WebCallCodeRequest> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [call] = await tx.select({ id: calls.id, visitorId: conversations.widgetVisitorId }).from(calls)
      .leftJoin(conversations, and(eq(conversations.id, calls.conversationId), eq(conversations.businessId, calls.businessId)))
      .where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId))).limit(1);
    if (!call) return { ok: false, reason: "unknown_call" };
    const sender = await resolveSmsSender(tx, input.businessId);
    if (!sender || !canTextNumber(sender, input.phone)) return { ok: false, reason: "cannot_text" };
    const [contact] = await tx.select({ status: contacts.smsConsentStatus }).from(contacts).where(and(eq(contacts.businessId, input.businessId), eq(contacts.phone, input.phone))).limit(1);
    if (contact?.status === "opted_out") return { ok: false, reason: "opted_out" };
    // Serializes requests for the business, so two at once can't both pass a limit.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`web-call-phone:${input.businessId}`}))`);
    const since = new Date(now.getTime() - DAY_MS);
    const count = async (where: ReturnType<typeof and>) => (await tx.select({ count: sql<number>`count(*)::int` }).from(webCallPhoneChecks).where(where))[0]?.count ?? 0;
    const scope = eq(webCallPhoneChecks.businessId, input.businessId);
    if (await count(and(scope, eq(webCallPhoneChecks.callId, input.callId))) >= WEB_CALL_CODES_PER_CALL) return { ok: false, reason: "too_many_for_call" };
    const visitorId = call.visitorId ?? null;
    if (visitorId && await count(and(scope, eq(webCallPhoneChecks.visitorId, visitorId), gt(webCallPhoneChecks.createdAt, since))) >= WEB_CALL_CODES_PER_VISITOR_DAY) return { ok: false, reason: "too_many_for_visitor" };
    if (await count(and(scope, eq(webCallPhoneChecks.phoneE164, input.phone), gt(webCallPhoneChecks.createdAt, since))) >= WEB_CALL_CODES_PER_PHONE_DAY) return { ok: false, reason: "too_many_for_number" };
    // Counted last, so a request the limits above refuse uses none of these.
    const refusal = await countSmsCodeSend(context, { businessId: input.businessId });
    if (refusal) return { ok: false, reason: refusal === "business_limit" ? "too_many_for_business" : "unavailable" };
    await tx.update(webCallPhoneChecks).set({ status: "superseded", codeHash: null, updatedAt: now })
      .where(and(scope, eq(webCallPhoneChecks.callId, input.callId), eq(webCallPhoneChecks.phoneE164, input.phone), inArray(webCallPhoneChecks.status, ["queued", "sending", "sent"])));
    const [check] = await tx.insert(webCallPhoneChecks).values({ businessId: input.businessId, callId: input.callId, visitorId, phoneE164: input.phone, status: "queued", createdAt: now, updatedAt: now }).returning({ id: webCallPhoneChecks.id });
    await enqueueOutbox(tx, { topic: "webCall.sendPhoneCode", businessId: input.businessId, aggregateType: "web_call_phone_check", aggregateId: check!.id, dedupeKey: `web-call-phone-code:${check!.id}`, payload: { checkId: check!.id } });
    return { ok: true, checkId: check!.id };
  });
}

/**
 * Worker: takes a queued check and makes its code, keeping only the hash.
 * Null when the check isn't waiting to go out, or the number can't be texted.
 */
export async function issueWebCallPhoneCode(context: DomainContext, input: { businessId: string; checkId: string; now?: Date }): Promise<{ to: string; from: string; code: string; businessName: string; locale: InterfaceLocale } | null> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const scope = and(eq(webCallPhoneChecks.id, input.checkId), eq(webCallPhoneChecks.businessId, input.businessId));
    const [claimed] = await tx.update(webCallPhoneChecks).set({ status: "sending", updatedAt: now })
      .where(and(scope, or(eq(webCallPhoneChecks.status, "queued"), and(eq(webCallPhoneChecks.status, "sending"), lt(webCallPhoneChecks.updatedAt, new Date(now.getTime() - SEND_LEASE_MS))))))
      .returning({ phone: webCallPhoneChecks.phoneE164 });
    if (!claimed) return null;
    const sender = await resolveSmsSender(tx, input.businessId);
    if (!sender || !canTextNumber(sender, claimed.phone)) {
      await tx.update(webCallPhoneChecks).set({ status: "failed", lastError: "The business can't text this number.", updatedAt: now }).where(scope);
      return null;
    }
    const code = newWebCallCode();
    await tx.update(webCallPhoneChecks).set({ codeHash: hashCode(input.checkId, code), attemptCount: 0, expiresAt: new Date(now.getTime() + VERIFICATION_CODE_TTL_MS), updatedAt: now }).where(scope);
    const [business] = await tx.select({ name: businesses.name, locale: businesses.defaultLocale }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    return { to: claimed.phone, from: sender, code, businessName: business?.name ?? "", locale: normalizeInterfaceLocale(business?.locale ?? "") ?? "en" };
  });
}

/** Worker: the carrier took the code, so the caller can read it back. */
export async function markWebCallPhoneCodeSent(context: DomainContext, input: { businessId: string; checkId: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => (await tx.update(webCallPhoneChecks).set({ status: "sent", lastError: null, updatedAt: new Date() })
    .where(and(eq(webCallPhoneChecks.id, input.checkId), eq(webCallPhoneChecks.businessId, input.businessId), eq(webCallPhoneChecks.status, "sending"), isNotNull(webCallPhoneChecks.codeHash)))
    .returning({ id: webCallPhoneChecks.id })).length > 0);
}

/** Worker: the send failed. A retry makes a new code, so the hash goes either way. */
export async function releaseWebCallPhoneCode(context: DomainContext, input: { businessId: string; checkId: string; retry: boolean; error: string }): Promise<void> {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await tx.update(webCallPhoneChecks).set({ status: input.retry ? "queued" : "failed", codeHash: null, lastError: input.error, updatedAt: new Date() })
      .where(and(eq(webCallPhoneChecks.id, input.checkId), eq(webCallPhoneChecks.businessId, input.businessId), eq(webCallPhoneChecks.status, "sending")));
  });
}

export type WebCallCodeCheck =
  | { ok: true }
  | { ok: false; reason: "no_code" | "not_sent_yet" | "expired" | "mismatch" | "locked"; attemptsLeft?: number };

/**
 * Checks the code the caller read back against the latest one sent to that
 * number on the call. A code takes WEB_CALL_CODE_MAX_ATTEMPTS wrong readings
 * and expires after VERIFICATION_CODE_TTL_MS.
 */
export async function verifyWebCallPhoneCode(context: DomainContext, input: { businessId: string; callId: string; phone: string; code: string; now?: Date }): Promise<WebCallCodeCheck> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [check] = await latestCheck(tx, input);
    if (!check) return { ok: false, reason: "no_code" };
    if (check.status === "verified") return { ok: true };
    if (check.status === "queued" || check.status === "sending") return { ok: false, reason: "not_sent_yet" };
    if (check.status !== "sent" || !check.codeHash) return { ok: false, reason: check.status === "failed" && check.attemptCount >= WEB_CALL_CODE_MAX_ATTEMPTS ? "locked" : "no_code" };
    const scope = eq(webCallPhoneChecks.id, check.id);
    if (!check.expiresAt || check.expiresAt <= now) {
      await tx.update(webCallPhoneChecks).set({ status: "expired", codeHash: null, updatedAt: now }).where(scope);
      return { ok: false, reason: "expired" };
    }
    const given = Buffer.from(hashCode(check.id, input.code.replace(/\D/g, "")));
    const expected = Buffer.from(check.codeHash);
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      await tx.update(webCallPhoneChecks).set({ status: "verified", verifiedAt: now, codeHash: null, updatedAt: now }).where(scope);
      return { ok: true };
    }
    const attempts = check.attemptCount + 1;
    const locked = attempts >= WEB_CALL_CODE_MAX_ATTEMPTS;
    await tx.update(webCallPhoneChecks).set({ attemptCount: attempts, ...(locked ? { status: "failed" as const, codeHash: null, lastError: "Too many wrong codes." } : {}), updatedAt: now }).where(scope);
    return locked ? { ok: false, reason: "locked" } : { ok: false, reason: "mismatch", attemptsLeft: WEB_CALL_CODE_MAX_ATTEMPTS - attempts };
  });
}

async function latestCheck(tx: DatabaseTransaction, input: { businessId: string; callId: string; phone: string }) {
  return await tx.select({ id: webCallPhoneChecks.id, status: webCallPhoneChecks.status, codeHash: webCallPhoneChecks.codeHash, expiresAt: webCallPhoneChecks.expiresAt, attemptCount: webCallPhoneChecks.attemptCount })
    .from(webCallPhoneChecks)
    .where(and(eq(webCallPhoneChecks.businessId, input.businessId), eq(webCallPhoneChecks.callId, input.callId), eq(webCallPhoneChecks.phoneE164, input.phone), ne(webCallPhoneChecks.status, "superseded")))
    .orderBy(desc(webCallPhoneChecks.createdAt)).limit(1);
}

/** Whether the caller read back a code sent to this number on this call, within the last hour. */
export async function webCallPhoneConfirmedInTransaction(tx: DatabaseTransaction, input: { businessId: string; callId: string; phone: string; now?: Date }): Promise<boolean> {
  const since = new Date((input.now ?? new Date()).getTime() - CONFIRMED_FOR_MS);
  const [row] = await tx.select({ id: webCallPhoneChecks.id }).from(webCallPhoneChecks)
    .where(and(eq(webCallPhoneChecks.businessId, input.businessId), eq(webCallPhoneChecks.callId, input.callId), eq(webCallPhoneChecks.phoneE164, input.phone), eq(webCallPhoneChecks.status, "verified"), gt(webCallPhoneChecks.verifiedAt, since)))
    .limit(1);
  return Boolean(row);
}

export async function webCallPhoneConfirmed(context: DomainContext, input: { businessId: string; callId: string; phone: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await webCallPhoneConfirmedInTransaction(tx, input));
}
