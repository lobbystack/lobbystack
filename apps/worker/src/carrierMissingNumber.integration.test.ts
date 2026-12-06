import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { businesses, businessNotifications, createDatabaseClient, defaultAgentIdOf, numberTrials, outboxMessages, phoneNumbers, productEvents, users, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { convertNumberTrialInTransaction, createBusiness, markNumberMissingAtCarrier, reconcileCarrierNumbers } from "@lobbystack/domain";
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

/** A carrier account that answers its account check and lists these ids. */
function listingTwilio(ids: string[]) {
  return {
    confirmAccount: vi.fn(async () => undefined),
    listOwnedPhoneNumbers: vi.fn(async () => ({ numbers: ids.map((providerPhoneId, index) => ({ providerPhoneId, e164: `+1212555${String(index).padStart(4, "0")}` })), reportedTotal: ids.length })),
  };
}

/** Another number in the business, with `reason` as its reclaim reason. */
async function extraNumber(tx: DatabaseTransaction, businessId: string, reason: string | null) {
  const e164 = `+1438555${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;
  const providerPhoneId = `PN${randomUUID().replaceAll("-", "")}`;
  const [number] = await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164, providerPhoneId, status: "active", reclaimScheduledAt: reason ? new Date(Date.now() + 86_400_000) : null, reclaimReason: reason }).returning({ id: phoneNumbers.id });
  return { phoneNumberId: number!.id, providerPhoneId, e164 };
}

// Rows written by the test count as older than the run's ten-minute margin.
const later = () => new Date(Date.now() + 60 * 60_000);

describe.skipIf(!client)("the daily carrier reconciliation, against PostgreSQL", () => {
  it("marks released the trial and ended-plan numbers the carrier no longer has, and leaves paying ones", async () => {
    await rollbackTest(async (tx) => {
      const trial = await trialBusiness(tx, { releaseAt: new Date(Date.now() + 20 * 86_400_000) });
      const kept = await extraNumber(tx, trial.businessId, null);
      const ended = await extraNumber(tx, trial.businessId, "subscription_ended");
      const paying = await extraNumber(tx, trial.businessId, null);
      const sender = await extraNumber(tx, trial.businessId, "subscription_ended");
      const carrier = listingTwilio([kept.providerPhoneId]);

      const result = await asWorker(tx, (db) => reconcileCarrierNumbers({ db }, { carrier: "twilio", inventory: carrier, listBusinesses: async () => [trial.businessId], sharedSender: sender.e164, now: later }));
      expect(result).toMatchObject({ skipped: null, listed: 1, held: 4, markedMissing: 2, reportedNotChanged: 1, unchanged: [{ businessId: trial.businessId, phoneNumberId: paying.phoneNumberId }] });

      const after = await state(tx, trial.businessId, trial.phoneNumberId);
      expect(after.number).toMatchObject({ status: "reclaimed", reason: "carrier_missing", releaseAt: null, voice: false });
      expect(after.trial).toBe("released");
      expect(after.events).toEqual([expect.objectContaining({ carrier: "twilio", job: "reconcile" }), expect.objectContaining({ carrier: "twilio", job: "reconcile" })]);
      const status = async (id: string) => (await tx.select({ status: phoneNumbers.status, reason: phoneNumbers.reclaimReason }).from(phoneNumbers).where(eq(phoneNumbers.id, id)))[0];
      expect(await status(ended.phoneNumberId)).toEqual({ status: "reclaimed", reason: "carrier_missing" });
      expect(await status(kept.phoneNumberId)).toEqual({ status: "active", reason: null });
      expect(await status(paying.phoneNumberId)).toEqual({ status: "active", reason: null });
      // The shared sender isn't listed on this account, and stays.
      expect(await status(sender.phoneNumberId)).toEqual({ status: "active", reason: "subscription_ended" });
    });
  });

  it("changes nothing when none of our numbers is in the carrier's list", async () => {
    await rollbackTest(async (tx) => {
      const trial = await trialBusiness(tx, { releaseAt: new Date(Date.now() + 20 * 86_400_000) });
      const result = await asWorker(tx, (db) => reconcileCarrierNumbers({ db }, { carrier: "twilio", inventory: listingTwilio(["PNelsewhere"]), listBusinesses: async () => [trial.businessId], now: later }));
      expect(result).toMatchObject({ skipped: "no_overlap", markedMissing: 0 });
      expect((await state(tx, trial.businessId, trial.phoneNumberId)).number).toMatchObject({ status: "active", reason: "trial" });
    });
  });

  it("leaves a trial that converted after the run read it", async () => {
    await rollbackTest(async (tx) => {
      const trial = await trialBusiness(tx, { releaseAt: new Date(Date.now() + 20 * 86_400_000) });
      const [row] = await tx.select({ providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(eq(phoneNumbers.id, trial.phoneNumberId));
      const unchangedSince = later();
      // The business paid: the trial converts and its number is kept.
      await asWorker(tx, (db) => withBusinessTransaction(db, { businessId: trial.businessId, actorType: "worker" }, (inner) => convertNumberTrialInTransaction(inner, { businessId: trial.businessId })));

      const marked = await asWorker(tx, (db) => markNumberMissingAtCarrier({ db }, { businessId: trial.businessId, phoneNumberId: trial.phoneNumberId, carrier: "twilio", job: "reconcile", expect: { providerPhoneId: row!.providerPhoneId!, unchangedSince } }));
      expect(marked).toBe(false);
      const after = await state(tx, trial.businessId, trial.phoneNumberId);
      expect(after.number).toMatchObject({ status: "active", reason: null });
      expect(after.trial).toBe("converted");
      expect(after.events).toEqual([]);
    });
  });

  it("leaves a number changed after the run started, or held under another carrier id", async () => {
    await rollbackTest(async (tx) => {
      const trial = await trialBusiness(tx, { releaseAt: new Date(Date.now() + 20 * 86_400_000) });
      const mark = (expect: { providerPhoneId: string; unchangedSince: Date }) => asWorker(tx, (db) => markNumberMissingAtCarrier({ db }, { businessId: trial.businessId, phoneNumberId: trial.phoneNumberId, carrier: "twilio", job: "reconcile", expect }));
      const [row] = await tx.select({ providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(eq(phoneNumbers.id, trial.phoneNumberId));
      await expect(mark({ providerPhoneId: row!.providerPhoneId!, unchangedSince: new Date(Date.now() - 60 * 60_000) })).resolves.toBe(false);
      await expect(mark({ providerPhoneId: "PNsomeoneelse", unchangedSince: later() })).resolves.toBe(false);
      expect((await state(tx, trial.businessId, trial.phoneNumberId)).number).toMatchObject({ status: "active", reason: "trial" });
    });
  });
});

/** A Twilio that releases every number it's asked to. */
function releasingTwilio() {
  const releasePhoneNumber = vi.fn(async () => undefined);
  const adapters = { carrier: "twilio", inventory: { carrier: "twilio", releasePhoneNumber } } as unknown as CarrierAdapters;
  return { releasePhoneNumber, telephony: { forNumber: (carrier: string | null | undefined) => (carrier === "twilio" ? adapters : undefined) } as never };
}

describe.skipIf(!client)("a release left reclaiming, against PostgreSQL", () => {
  /** Leaves the trial's number as a release whose worker stopped `minutesAgo` minutes ago left it. */
  async function leftReclaiming(tx: DatabaseTransaction, minutesAgo: number) {
    const trial = await trialBusiness(tx, { releaseAt: new Date(Date.now() - 2 * 86_400_000) });
    await tx.update(phoneNumbers).set({ status: "reclaiming", updatedAt: new Date(Date.now() - minutesAgo * 60_000) }).where(eq(phoneNumbers.id, trial.phoneNumberId));
    return trial;
  }
  const queuedReleases = async (tx: DatabaseTransaction, businessId: string) => (await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "phoneNumber.reclaim")))).map((row) => row.payload);

  it("is released by the hourly sweep once it has been reclaiming for over an hour", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await leftReclaiming(tx, 90);
      const twilio = releasingTwilio();

      await asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, {}), { domain: { db }, telephony: twilio.telephony }));
      expect(await queuedReleases(tx, businessId)).toEqual([{ phoneNumberId }]);
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toEqual({ status: "completed", entityId: phoneNumberId });

      expect(twilio.releasePhoneNumber).toHaveBeenCalledTimes(1);
      const after = await state(tx, businessId, phoneNumberId);
      expect(after.number).toMatchObject({ status: "reclaimed", reason: "trial", releaseAt: null, voice: false });
      expect(after.bell).toEqual(["number_released"]);
    });
  });

  it("goes through the missing-number path when the carrier no longer has it", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await leftReclaiming(tx, 90);
      const twilio = goneTwilio();
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toEqual({ status: "completed", entityId: phoneNumberId });
      const after = await state(tx, businessId, phoneNumberId);
      expect(after.number).toMatchObject({ status: "reclaimed", reason: "carrier_missing" });
      expect(after.events).toEqual([expect.objectContaining({ carrier: "twilio", job: "release" })]);
    });
  });

  it("is left to the release under way for its first hour", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await leftReclaiming(tx, 10);
      const twilio = releasingTwilio();

      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, {}), { domain: { db }, telephony: twilio.telephony }))).resolves.toMatchObject({ status: "skipped" });
      expect(await queuedReleases(tx, businessId)).toEqual([]);
      await expect(asWorker(tx, (db) => handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain: { db }, telephony: twilio.telephony }))).resolves.toEqual({ status: "skipped", entityId: phoneNumberId });
      expect(twilio.releasePhoneNumber).not.toHaveBeenCalled();
      expect((await state(tx, businessId, phoneNumberId)).number).toMatchObject({ status: "reclaiming" });
    });
  });
});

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
