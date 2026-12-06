import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { businesses, calls, contacts, conversations, createDatabaseClient, outboxMessages, webCallPhoneChecks, widgetVisitors, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { issueWebCallPhoneCode, markWebCallPhoneCodeSent, requestWebCallPhoneCode, verifyWebCallPhoneCode, webCallPhoneConfirmed, WEB_CALL_CODES_PER_CALL, WEB_CALL_CODES_PER_PHONE_DAY, WEB_CALL_CODES_PER_VISITOR_DAY } from "./webCallPhoneChecks";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Website call phone check tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });
// A cloud business texts customers from the shared toll-free sender.
beforeEach(() => { vi.stubEnv("TELEPHONY_ALERT_SMS_FROM", "+18885550100"); });

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  try {
    await client!.db.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

/** A business with a website call from one visitor, and `more` other calls from the same visitor. */
async function seed(tx: DatabaseTransaction, more = 0) {
  const businessId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Maple Clinic", timezone: "UTC", businessType: "test" });
  const [visitor] = await tx.insert(widgetVisitors).values({ id: randomUUID(), businessId }).returning({ id: widgetVisitors.id });
  const call = async () => {
    const [conversation] = await tx.insert(conversations).values({ businessId, channel: "web_voice", widgetVisitorId: visitor!.id }).returning({ id: conversations.id });
    const [row] = await tx.insert(calls).values({ businessId, conversationId: conversation!.id, providerCallId: randomUUID(), transport: "web", startedAt: new Date() }).returning({ id: calls.id });
    return row!.id;
  };
  const callId = await call();
  const others = [];
  for (let index = 0; index < more; index += 1) others.push(await call());
  await tx.execute(sql`set local role lobbystack_worker`);
  return { businessId, callId, others, context: { db: tx as unknown as Database } };
}

const phone = "+14165550123";

/** Sends the queued code as the worker would, and returns it. */
async function sent(context: { db: Database }, businessId: string, checkId: string) {
  const issued = await issueWebCallPhoneCode(context, { businessId, checkId });
  expect(issued).toMatchObject({ to: phone, from: "+18885550100", businessName: "Maple Clinic" });
  expect(await markWebCallPhoneCodeSent(context, { businessId, checkId })).toBe(true);
  return issued!.code;
}

describe.skipIf(!client)("website call phone codes against PostgreSQL", () => {
  it("texts a 4-digit code, keeps only its hash, and confirms the number once the caller reads it back", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, context } = await seed(tx);
      const requested = await requestWebCallPhoneCode(context, { businessId, callId, phone });
      expect(requested).toMatchObject({ ok: true });
      const checkId = (requested as { checkId: string }).checkId;
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: "0000" })).toEqual({ ok: false, reason: "not_sent_yet" });
      const code = await sent(context, businessId, checkId);
      expect(code).toMatch(/^\d{4}$/);
      expect(await webCallPhoneConfirmed(context, { businessId, callId, phone })).toBe(false);
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: code.split("").join(" ") })).toEqual({ ok: true });
      expect(await webCallPhoneConfirmed(context, { businessId, callId, phone })).toBe(true);
      // Confirmed on this call only, and for this number only.
      expect(await webCallPhoneConfirmed(context, { businessId, callId: randomUUID(), phone })).toBe(false);
      expect(await webCallPhoneConfirmed(context, { businessId, callId, phone: "+14165550199" })).toBe(false);
      await tx.execute(sql`reset role`);
      const [row] = await tx.select({ codeHash: webCallPhoneChecks.codeHash, status: webCallPhoneChecks.status }).from(webCallPhoneChecks).where(eq(webCallPhoneChecks.id, checkId));
      expect(row).toEqual({ codeHash: null, status: "verified" });
      const [job] = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "webCall.sendPhoneCode")));
      // The queued job names the check, never the code.
      expect(job?.payload).toEqual({ checkId });
    });
  });

  it("stops a code after three wrong readings, and expires it after ten minutes", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, context } = await seed(tx);
      const first = await requestWebCallPhoneCode(context, { businessId, callId, phone }) as { checkId: string };
      const code = await sent(context, businessId, first.checkId);
      const wrong = code === "1111" ? "2222" : "1111";
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: wrong })).toEqual({ ok: false, reason: "mismatch", attemptsLeft: 2 });
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: wrong })).toEqual({ ok: false, reason: "mismatch", attemptsLeft: 1 });
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: wrong })).toEqual({ ok: false, reason: "locked" });
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code })).toEqual({ ok: false, reason: "locked" });

      const second = await requestWebCallPhoneCode(context, { businessId, callId, phone }) as { checkId: string };
      const fresh = await sent(context, businessId, second.checkId);
      expect(await verifyWebCallPhoneCode(context, { businessId, callId, phone, code: fresh, now: new Date(Date.now() + 11 * 60_000) })).toEqual({ ok: false, reason: "expired" });
      expect(await webCallPhoneConfirmed(context, { businessId, callId, phone })).toBe(false);
    });
  });

  it("limits codes per call, per visitor and per number", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, others, context } = await seed(tx, 3);
      for (let index = 0; index < WEB_CALL_CODES_PER_CALL; index += 1) expect(await requestWebCallPhoneCode(context, { businessId, callId, phone: `+1416555020${index}` })).toMatchObject({ ok: true });
      expect(await requestWebCallPhoneCode(context, { businessId, callId, phone: "+14165550209" })).toEqual({ ok: false, reason: "too_many_for_call" });
      // The same visitor on other calls stops at the day's limit.
      let visitorSent = WEB_CALL_CODES_PER_CALL;
      for (const other of others) {
        while (visitorSent < WEB_CALL_CODES_PER_VISITOR_DAY) {
          const result = await requestWebCallPhoneCode(context, { businessId, callId: other, phone: `+1416555030${visitorSent}` });
          if (!result.ok) break;
          visitorSent += 1;
        }
      }
      expect(await requestWebCallPhoneCode(context, { businessId, callId: others.at(-1)!, phone: "+14165550399" })).toEqual({ ok: false, reason: "too_many_for_visitor" });
    });
    await rollbackTest(async (tx) => {
      const { businessId, context } = await seed(tx);
      await tx.execute(sql`reset role`);
      const callIds = [];
      for (let index = 0; index <= WEB_CALL_CODES_PER_PHONE_DAY; index += 1) {
        const [conversation] = await tx.insert(conversations).values({ businessId, channel: "web_voice" }).returning({ id: conversations.id });
        callIds.push((await tx.insert(calls).values({ businessId, conversationId: conversation!.id, providerCallId: randomUUID(), transport: "web", startedAt: new Date() }).returning({ id: calls.id }))[0]!.id);
      }
      await tx.execute(sql`set local role lobbystack_worker`);
      for (const id of callIds.slice(0, WEB_CALL_CODES_PER_PHONE_DAY)) expect(await requestWebCallPhoneCode(context, { businessId, callId: id, phone })).toMatchObject({ ok: true });
      expect(await requestWebCallPhoneCode(context, { businessId, callId: callIds.at(-1)!, phone })).toEqual({ ok: false, reason: "too_many_for_number" });
    });
  });

  it("refuses once the business's day or everyone's hour is used up, or the counter fails, and queues nothing", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, context } = await seed(tx);
      const counter = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockRejectedValueOnce(new Error("Redis is down.")).mockResolvedValueOnce(0);
      const limited = { ...context, smsCodeCounter: counter };
      expect(await requestWebCallPhoneCode(limited, { businessId, callId, phone })).toEqual({ ok: false, reason: "too_many_for_business" });
      expect(await requestWebCallPhoneCode(limited, { businessId, callId, phone })).toEqual({ ok: false, reason: "unavailable" });
      expect(await requestWebCallPhoneCode(limited, { businessId, callId, phone })).toEqual({ ok: false, reason: "unavailable" });
      expect(counter).toHaveBeenLastCalledWith([expect.objectContaining({ name: "business-day", key: businessId }), expect.objectContaining({ name: "all-hour" })]);
      await tx.execute(sql`reset role`);
      expect(await tx.select({ id: webCallPhoneChecks.id }).from(webCallPhoneChecks).where(eq(webCallPhoneChecks.businessId, businessId))).toEqual([]);
      await tx.execute(sql`set local role lobbystack_worker`);
      expect(await requestWebCallPhoneCode(limited, { businessId, callId, phone })).toMatchObject({ ok: true });
    });
  });

  it("doesn't count a request the call's own limits refuse", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, context } = await seed(tx);
      const counter = vi.fn().mockResolvedValue(0);
      const counted = { ...context, smsCodeCounter: counter };
      for (let index = 0; index < WEB_CALL_CODES_PER_CALL; index += 1) await requestWebCallPhoneCode(counted, { businessId, callId, phone: `+1416555020${index}` });
      expect(await requestWebCallPhoneCode(counted, { businessId, callId, phone: "+14165550209" })).toEqual({ ok: false, reason: "too_many_for_call" });
      expect(counter).toHaveBeenCalledTimes(WEB_CALL_CODES_PER_CALL);
    });
  });

  it("refuses a number that opted out or that the business can't text", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, callId, context } = await seed(tx);
      await tx.execute(sql`reset role`);
      await tx.insert(contacts).values({ businessId, phone, smsConsentStatus: "opted_out" });
      await tx.execute(sql`set local role lobbystack_worker`);
      expect(await requestWebCallPhoneCode(context, { businessId, callId, phone })).toEqual({ ok: false, reason: "opted_out" });
      // The toll-free sender reaches only +1 numbers.
      expect(await requestWebCallPhoneCode(context, { businessId, callId, phone: "+381695021111" })).toEqual({ ok: false, reason: "cannot_text" });
    });
  });
});
