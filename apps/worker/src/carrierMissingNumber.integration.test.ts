import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { businesses, businessNotifications, createDatabaseClient, defaultAgentIdOf, numberTrials, outboxMessages, phoneNumbers, productEvents, users, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { createBusiness } from "@lobbystack/domain";
import { CarrierNumberMissingError, type CarrierAdapters } from "@lobbystack/providers/telephony/types";
import { createTwilioCarrier } from "@lobbystack/providers/twilio/twilioCarrier";
import type { TwilioProvider } from "@lobbystack/providers/twilio/twilioProvider";

import { handleJob } from "./handlers";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Carrier missing number tests require a dedicated local test database.");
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

/** Runs the job as the worker's role, as production does. */
async function asWorker<T>(tx: DatabaseTransaction, run: (db: Database) => Promise<T>): Promise<T> {
  await tx.execute(sql`set local session authorization lobbystack_worker`);
  try {
    return await run(tx as unknown as Database);
  } finally {
    await tx.execute(sql`reset session authorization`);
  }
}

/** A Twilio that no longer has any number: every release and route answers that the number is missing. */
function goneTwilio() {
  const releasePhoneNumber = vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw new CarrierNumberMissingError("twilio", providerPhoneId); });
  const routeNumber = vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw new CarrierNumberMissingError("twilio", providerPhoneId); });
  const adapters = { carrier: "twilio", inventory: { carrier: "twilio", releasePhoneNumber }, routing: { carrier: "twilio", forwardsRefusedCalls: false, missingSetup: () => undefined, routeNumber } } as unknown as CarrierAdapters;
  return { releasePhoneNumber, routeNumber, telephony: { forNumber: (carrier: string | null | undefined) => (carrier === "twilio" ? adapters : undefined) } as never };
}

/**
 * The real Twilio adapter on credentials from another account: every number
 * answers 404, and so does the SIP trunk in TWILIO_SIP_TRUNK_SID.
 */
function otherAccountTwilio() {
  const notFound = () => Object.assign(new Error("The requested resource was not found"), { status: 404, code: 20404 });
  const provider = {
    releasePhoneNumber: vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw new CarrierNumberMissingError("twilio", providerPhoneId, notFound()); }),
    routeNumber: vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw new CarrierNumberMissingError("twilio", providerPhoneId, notFound()); }),
    addNumberToSipTrunk: vi.fn(async ({ providerPhoneId }: { providerPhoneId: string }) => { throw new CarrierNumberMissingError("twilio", providerPhoneId, notFound()); }),
    fetchSipTrunk: vi.fn(async () => { throw notFound(); }),
  };
  const adapters = createTwilioCarrier({ APP_BASE_URL: "https://app.example.test", TWILIO_SIP_TRUNK_SID: "TK1" }, provider as unknown as TwilioProvider)!;
  return { provider, telephony: { forNumber: (carrier: string | null | undefined) => (carrier === "twilio" ? adapters : undefined) } as never };
}

const job = (type: JobEnvelope["type"], businessId: string, payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type, queue: "maintenance", businessId, payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false });

/** A direct cloud business on a free trial whose number Twilio no longer has. */
async function trialBusiness(tx: DatabaseTransaction, input: { releaseAt: Date }) {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
  await tx.execute(sql`set local role lobbystack_app`);
  const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Gone number clinic", timezone: "America/Toronto", businessType: "test" });
  await tx.execute(sql`reset role`);
  await tx.update(businesses).set({ deploymentMode: "cloud", onboardingStage: "complete", telemetryEnabled: true }).where(eq(businesses.id, businessId));
  const e164 = `+1416555${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;
  const [number] = await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, status: "active", reclaimScheduledAt: input.releaseAt, reclaimReason: "trial" }).returning({ id: phoneNumbers.id });
  const endsAt = new Date(Date.now() + 7 * 86_400_000);
  await tx.insert(numberTrials).values({ businessId, userId, phoneNumberId: number!.id, verifiedPhone: "+14165550111", status: "active", startedAt: new Date(endsAt.getTime() - 14 * 86_400_000), endsAt });
  return { businessId, phoneNumberId: number!.id };
}

async function state(tx: DatabaseTransaction, businessId: string, phoneNumberId: string) {
  const [number] = await tx.select({ status: phoneNumbers.status, reason: phoneNumbers.reclaimReason, releaseAt: phoneNumbers.reclaimScheduledAt, voice: phoneNumbers.voiceEnabled, updatedAt: phoneNumbers.updatedAt }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId));
  const [trial] = await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, businessId));
  const events = await tx.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "ops.carrier_number_missing")));
  const bell = await tx.select({ kind: businessNotifications.kind }).from(businessNotifications).where(and(eq(businessNotifications.businessId, businessId), eq(businessNotifications.kind, "number_released")));
  return { number, trial: trial?.status, events: events.map((row) => row.properties as Record<string, unknown>), bell: bell.map((row) => row.kind) };
}

describe.skipIf(!client)("a number the carrier no longer has, against PostgreSQL", () => {
  it("is marked released by the hourly sweep's release, which never tries it again", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await trialBusiness(tx, { releaseAt: new Date(Date.now() - 60_000) });
      const twilio = goneTwilio();
      const before = new Date();

      // The hourly sweep queues the due release.
      await asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, {}), { domain: { db }, telephony: twilio.telephony }));
      const queued = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "phoneNumber.reclaim")));
      expect(queued.map((row) => row.payload)).toEqual([{ phoneNumberId }]);

      // The release finds the number gone at Twilio and finishes without an error.
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toEqual({ status: "completed", entityId: phoneNumberId });
      const after = await state(tx, businessId, phoneNumberId);
      expect(after.number).toMatchObject({ status: "reclaimed", reason: "carrier_missing", releaseAt: null, voice: false });
      expect(after.number!.updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1_000);
      expect(after.trial).toBe("released");
      expect(after.events).toEqual([expect.objectContaining({ carrier: "twilio", job: "release", businessId })]);
      expect(JSON.stringify(after.events)).not.toMatch(/\+1416/);
      expect(after.bell).toEqual(["number_released"]);

      // The next sweep queues nothing, and a release or route for it doesn't call Twilio.
      await tx.delete(outboxMessages).where(eq(outboxMessages.businessId, businessId));
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, {}), { domain: { db }, telephony: twilio.telephony }))).resolves.toMatchObject({ status: "skipped" });
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toMatchObject({ status: "skipped" });
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.route", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toMatchObject({ status: "skipped" });
      expect(twilio.releasePhoneNumber).toHaveBeenCalledTimes(1);
      expect(twilio.routeNumber).not.toHaveBeenCalled();
    });
  });

  it("is marked released by a routing job, before its release is due", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await trialBusiness(tx, { releaseAt: new Date(Date.now() + 20 * 86_400_000) });
      const twilio = goneTwilio();

      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.route", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toEqual({ status: "skipped", entityId: phoneNumberId });
      const after = await state(tx, businessId, phoneNumberId);
      expect(after.number).toMatchObject({ status: "reclaimed", reason: "carrier_missing", releaseAt: null });
      expect(after.trial).toBe("released");
      expect(after.events).toEqual([expect.objectContaining({ carrier: "twilio", job: "route" })]);

      // Its scheduled release never comes up.
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toMatchObject({ status: "skipped" });
      expect(twilio.releasePhoneNumber).not.toHaveBeenCalled();
    });
  });
  it("is left as it is when the credentials belong to another account", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await trialBusiness(tx, { releaseAt: new Date(Date.now() - 60_000) });
      const twilio = otherAccountTwilio();

      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.route", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
      expect(twilio.provider.fetchSipTrunk).toHaveBeenCalledTimes(2);

      // The number is still the business's, its trial runs on, and nothing says it was released.
      const after = await state(tx, businessId, phoneNumberId);
      expect(after.number).toMatchObject({ status: "active", reason: "trial", voice: true });
      expect(after.number!.releaseAt).not.toBeNull();
      expect(after.trial).toBe("active");
      expect(after.events).toEqual([]);
      expect(after.bell).toEqual([]);
    });
  });
});
