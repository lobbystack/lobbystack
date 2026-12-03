import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { businessMemberships, businesses, createDatabaseClient, defaultAgentIdOf, numberTrials, phoneNumbers, productEvents, users, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { receiveInboundSms } from "./sms";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Trial early text integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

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

async function asWorker<T>(tx: DatabaseTransaction, run: (db: Database) => Promise<T>): Promise<T> {
  await tx.execute(sql`set local session authorization lobbystack_worker`);
  try {
    return await run(tx as unknown as Database);
  } finally {
    await tx.execute(sql`reset session authorization`);
  }
}

/** A cloud business with a number, on a free trial claimed `claimedMinutesAgo` ago when `trial` is set. */
async function seedBusiness(tx: DatabaseTransaction, input: { trial?: { claimedMinutesAgo: number; status?: string } }) {
  const businessId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Javor", timezone: "UTC", businessType: "test", telemetryEnabled: true, deploymentMode: "cloud" });
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner" });
  const e164 = `+1416${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
  const [number] = await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164, providerPhoneId: `PN-${businessId}` }).returning({ id: phoneNumbers.id });
  if (input.trial) {
    const claimedAt = new Date(Date.now() - input.trial.claimedMinutesAgo * 60_000);
    await tx.insert(numberTrials).values({ businessId, userId, phoneNumberId: number!.id, status: input.trial.status ?? "active", startedAt: claimedAt, endsAt: new Date(claimedAt.getTime() + 14 * 86_400_000), createdAt: claimedAt });
  }
  const receive = (from: string, body = "Your verification code is 482913") => asWorker(tx, (db) => receiveInboundSms({ db }, { businessId, providerMessageId: `SM-${randomUUID()}`, from, to: e164, body, payload: {} }));
  const events = async () => (await tx.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "ops.trial_number_early_text")))).map((row) => row.properties as Record<string, unknown>);
  return { businessId, receive, events };
}

describe.skipIf(!testUrl)("an early text to a trial number against PostgreSQL under production logins", () => {
  it("records an ops event for a text from a short code minutes after the claim, without the text or a phone number", async () => {
    await rollbackTest(async (tx) => {
      const business = await seedBusiness(tx, { trial: { claimedMinutesAgo: 3 } });
      await business.receive("32665");

      const events = await business.events();
      expect(events).toEqual([expect.objectContaining({ businessId: business.businessId, deploymentMode: "cloud", senderKind: "short_code" })]);
      expect(events[0]!.minutesSinceClaim).toBeGreaterThanOrEqual(2.9);
      expect(events[0]!.minutesSinceClaim).toBeLessThanOrEqual(3.2);
      expect(JSON.stringify(events[0])).not.toMatch(/482913|32665|\+1416/);
    });
  });

  it("names an alphanumeric sender", async () => {
    await rollbackTest(async (tx) => {
      const business = await seedBusiness(tx, { trial: { claimedMinutesAgo: 1 } });
      await business.receive("Verify");

      expect(await business.events()).toEqual([expect.objectContaining({ senderKind: "alphanumeric" })]);
    });
  });

  it("stays quiet after 30 minutes, without a trial, and for a trial that ended", async () => {
    await rollbackTest(async (tx) => {
      const late = await seedBusiness(tx, { trial: { claimedMinutesAgo: 31 } });
      await late.receive("32665");
      const paid = await seedBusiness(tx, {});
      await paid.receive("32665");
      const ended = await seedBusiness(tx, { trial: { claimedMinutesAgo: 5, status: "converted" } });
      await ended.receive("32665");

      expect([...await late.events(), ...await paid.events(), ...await ended.events()]).toEqual([]);
    });
  });

  it("leaves the trial and its number as they were", async () => {
    await rollbackTest(async (tx) => {
      const business = await seedBusiness(tx, { trial: { claimedMinutesAgo: 2 } });
      await business.receive("+14165550123");

      expect(await business.events()).toEqual([expect.objectContaining({ senderKind: "phone_number" })]);
      expect(await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, business.businessId))).toEqual([{ status: "active" }]);
      expect(await tx.select({ status: phoneNumbers.status }).from(phoneNumbers).where(eq(phoneNumbers.businessId, business.businessId))).toEqual([{ status: "active" }]);
    });
  });
});
