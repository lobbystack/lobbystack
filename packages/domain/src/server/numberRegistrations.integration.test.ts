import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { billingAccounts, businesses, businessNotifications, businessNumberCharges, createDatabaseClient, numberRegistrations, numberTrials, onboardingNumberClaimEvents, outboxMessages, phoneNumbers, productEvents, users, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { applyNumberRegistrationState, approvedNumberRegistration, assertNumberRegistrationCountry, beginNumberRegistration, dueNumberRegistrations, listNumberRegistrations, NUMBER_REGISTRATION_MAX_REVIEW_MS, purchaseRegistrationFor, recordNumberRegistrationSubmitted, reserveRegisteredNumberClaim } from "./numberRegistrations";
import { claimNumberProvisioning, completeNumberProvisioning, failNumberProvisioning } from "./phoneNumbers";
import { convertNumberTrialInTransaction, transferNumberRefusalInTransaction } from "./numberTrials";
import { createBusiness } from "./tenancy";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

const previousCountries = process.env.NUMBER_REGISTRATION_COUNTRIES;
beforeEach(() => { process.env.NUMBER_REGISTRATION_COUNTRIES = "FR,DE,ES"; });
afterEach(() => { if (previousCountries === undefined) delete process.env.NUMBER_REGISTRATION_COUNTRIES; else process.env.NUMBER_REGISTRATION_COUNTRIES = previousCountries; });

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

// Security-definer functions trust session_user, so switch it rather than the current role.
async function as<T>(tx: DatabaseTransaction, role: "lobbystack_app" | "lobbystack_worker", run: (db: Database) => Promise<T>): Promise<T> {
  await tx.execute(sql.raw(`set local session authorization ${role}`));
  try {
    return await run(tx as unknown as Database);
  } finally {
    await tx.execute(sql`reset session authorization`);
  }
}

const PARIS = "Europe/Paris";

/** A French owner's business on the plan given, still on the number step. */
async function frenchBusiness(tx: DatabaseTransaction, plan: { plan: string; subscriptionState: string } = { plan: "pro", subscriptionState: "active" }, addOn = plan.plan !== "free_cloud") {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Claire Martin", emailVerified: true });
  await tx.execute(sql`set local role lobbystack_app`);
  const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: `Boulangerie ${randomUUID()}`, timezone: PARIS, businessType: "test", browserTimezone: PARIS });
  await tx.execute(sql`reset role`);
  await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
  await tx.delete(billingAccounts).where(eq(billingAccounts.businessId, businessId));
  // A paying business's numbers here bill through the extra numbers add-on.
  await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, ...plan, ...(addOn ? { extraNumbersSubscriptionId: `sub_extra_${businessId}`, extraNumbersSubscriptionState: "active" } : {}) });
  return { userId, businessId };
}

async function outcome(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

const carrierRegistration = { registrationId: "BU00000000000000000000000000000001", endUserId: "IT00000000000000000000000000000001", addressId: "AD00000000000000000000000000000001", documentIds: ["RD00000000000000000000000000000001"] };

/** Buys the claim's number the way the worker does. */
async function buy(tx: DatabaseTransaction, businessId: string, claimId: string): Promise<string> {
  return await as(tx, "lobbystack_worker", async (db) => {
    const claim = await claimNumberProvisioning({ db }, { businessId, claimId });
    return await completeNumberProvisioning({ db }, { businessId, claimId, carrier: "twilio", e164: claim!.e164, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test" });
  });
}

/** Opens and submits a French registration, as the dashboard's route does once the carrier accepted it. */
async function submitted(tx: DatabaseTransaction, owner: { userId: string; businessId: string }) {
  const { id } = await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...owner, countryCode: "FR", carrier: "twilio", selection: { areaCode: "1", preferredE164: "+33100000001" }, monthlyPriceCents: 135 }));
  await as(tx, "lobbystack_app", async (db) => await recordNumberRegistrationSubmitted({ db }, { ...owner, registrationId: id, registration: carrierRegistration }));
  return id;
}

describe.skipIf(!testUrl)("number registrations against dedicated PostgreSQL roles", () => {
  it("opens one registration per country for a paying business with no number, and moves onboarding on once it's in review", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      const [row] = await tx.select().from(numberRegistrations).where(eq(numberRegistrations.id, id));
      expect(row).toMatchObject({ status: "in_review", countryCode: "FR", numberKind: "local", carrierRegistrationId: carrierRegistration.registrationId, carrierAddressId: carrierRegistration.addressId, carrierDocumentIds: carrierRegistration.documentIds, monthlyPriceCents: 135 });
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]?.stage).toBe("attribution");
      expect(await tx.select({ name: productEvents.name }).from(productEvents).where(and(eq(productEvents.businessId, owner.businessId), eq(productEvents.name, "billing.number_registration_submitted")))).toHaveLength(1);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...owner, countryCode: "FR", carrier: "twilio", selection: {} })))).toBe("number_registration_exists");
      expect(await as(tx, "lobbystack_app", async (db) => await listNumberRegistrations({ db }, owner))).toEqual([expect.objectContaining({ id, countryCode: "FR", status: "in_review", rejectedFields: [] })]);
    });
  });

  it("refuses with the same neutral code on Free, for a country this deployment didn't open, and outside the workspace's country", async () => {
    await rollbackTest(async (tx) => {
      const free = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      // Free starts a trial only for a number cheap enough to give away.
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...free, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 2500 })))).toBe("number_registration_unavailable");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...free, countryCode: "FR", carrier: "twilio", selection: {} })))).toBe("number_registration_unavailable");
      const unsubscribed = await frenchBusiness(tx, { plan: "pro", subscriptionState: "active" }, false);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...unsubscribed, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("extra_numbers_subscription_required");
      const paying = await frenchBusiness(tx);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...paying, countryCode: "IT", carrier: "telnyx", selection: {} })))).toBe("number_registration_unavailable");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "DE", browserTimezone: PARIS })))).toBe("number_registration_unavailable");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "FR", browserTimezone: PARIS, ipCountry: "IR" })))).toBe("number_registration_unavailable");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "FR", browserTimezone: PARIS })))).toBe("ok");
      expect(await tx.select({ id: numberRegistrations.id }).from(numberRegistrations).where(eq(numberRegistrations.businessId, free.businessId))).toEqual([]);
    });
  });

  it("keeps each business's registrations to its own members", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const other = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      const seen = await as(tx, "lobbystack_app", async (db) => await withBusinessTransaction(db, { userId: other.userId, businessId: other.businessId, actorType: "operator" }, async (inner) => await inner.select({ id: numberRegistrations.id }).from(numberRegistrations).where(eq(numberRegistrations.id, id))));
      expect(seen).toEqual([]);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(listNumberRegistrations({ db }, { userId: other.userId, businessId: owner.businessId })))).not.toBe("ok");
    });
  });

  it("buys the number under the business's bundle once Twilio approves it", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      expect(await as(tx, "lobbystack_worker", async (db) => await dueNumberRegistrations({ db }, { businessId: owner.businessId, now: new Date(Date.now() + 60 * 60_000) }))).toEqual([id]);
      expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }))).toBe("approved");
      expect(await tx.select({ topic: outboxMessages.topic }).from(outboxMessages).where(and(eq(outboxMessages.businessId, owner.businessId), eq(outboxMessages.topic, "numberRegistration.purchase")))).toHaveLength(1);
      expect(await tx.select({ kind: businessNotifications.kind }).from(businessNotifications).where(eq(businessNotifications.businessId, owner.businessId))).toEqual([{ kind: "number_registration_approved" }]);
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      expect(approved).toMatchObject({ countryCode: "FR", kind: "local", carrier: "twilio", createdBy: owner.userId, selection: { areaCode: "1", preferredE164: "+33100000001" } });
      const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000001" }));
      const [claim] = await tx.select({ selection: onboardingNumberClaimEvents.selectionContext, purpose: onboardingNumberClaimEvents.purpose }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, claimId));
      expect(claim).toMatchObject({ purpose: "onboarding", selection: { countryCode: "FR", kind: "local", carrier: "twilio", registrationId: id } });
      expect(await tx.select({ topic: outboxMessages.topic }).from(outboxMessages).where(and(eq(outboxMessages.businessId, owner.businessId), eq(outboxMessages.topic, "phoneNumber.provision")))).toHaveLength(1);
      expect(await as(tx, "lobbystack_worker", async (db) => await purchaseRegistrationFor({ db }, { businessId: owner.businessId, selection: claim!.selection }))).toEqual({ registrationId: carrierRegistration.registrationId, addressId: carrierRegistration.addressId });
      // The worker buys it as any other number.
      const phoneNumberId = await as(tx, "lobbystack_worker", async (db) => {
        const taken = await claimNumberProvisioning({ db }, { businessId: owner.businessId, claimId });
        return await completeNumberProvisioning({ db }, { businessId: owner.businessId, claimId, carrier: "twilio", e164: taken!.e164, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test" });
      });
      expect(phoneNumberId).toBeTruthy();
      const events = await tx.select({ name: productEvents.name, properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, owner.businessId), sql`${productEvents.name} in ('billing.number_registration_decided', 'billing.number_registration_number_bought')`));
      expect(events).toEqual(expect.arrayContaining([
        { name: "billing.number_registration_decided", properties: expect.objectContaining({ countryCode: "FR", kind: "local", carrier: "twilio", outcome: "approved" }) },
        { name: "billing.number_registration_number_bought", properties: expect.objectContaining({ countryCode: "FR", kind: "local", carrier: "twilio", monthlyPriceCents: 135 }) },
      ]));
      // The claim is taken, so a second purchase job finds nothing to buy.
      expect(await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }))).toBeNull();
    });
  });

  it("records what the carrier rejected, tells the business, and clears that once it sends its documents again", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "rejected", flagged: ["business_address_proof_info"], reason: "The bill is older than three months." } }))).toBe("rejected");
      expect(await as(tx, "lobbystack_app", async (db) => await listNumberRegistrations({ db }, owner))).toEqual([expect.objectContaining({ status: "rejected", rejectedFields: ["business_address_proof_info"] })]);
      const open = async () => await tx.select({ kind: businessNotifications.kind }).from(businessNotifications).where(and(eq(businessNotifications.businessId, owner.businessId), sql`${businessNotifications.resolvedAt} is null`));
      expect(await open()).toEqual([{ kind: "number_registration_rejected" }]);
      await submitted(tx, owner);
      expect(await open()).toEqual([]);
    });
  });

  it("fails a review the carrier hasn't answered in 60 days", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      const later = new Date(Date.now() + NUMBER_REGISTRATION_MAX_REVIEW_MS + 60_000);
      expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "in_review", flagged: [] }, now: later }))).toBe("failed");
      expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }))).toBeNull();
    });
  });
  it("bills a paid number at the carrier's price through the add-on, even as the business's only number", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000003" }));
      const phoneNumberId = await buy(tx, owner.businessId, claimId);
      const [charge] = await tx.select().from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId));
      expect(charge).toMatchObject({ countryCode: "FR", monthlyPriceCents: 135, billedAtCost: true });
      const due = await as(tx, "lobbystack_worker", async (db) => await withBusinessTransaction(db, { actorType: "worker" }, async (inner) => (await inner.execute<{ business_id: string; amount_cents: number; charged: boolean }>(sql`select business_id, amount_cents, charged from app.due_business_number_charges(${new Date(Date.now() + 60_000).toISOString()}::timestamptz, 500, '{}'::uuid[])`)).rows.filter((row) => row.business_id === owner.businessId)));
      expect(due).toEqual([{ business_id: owner.businessId, amount_cents: 135, charged: true }]);
    });
  });

  it("gives a business on Free its trial number with no verified mobile, transfers calls within its country, and starts billing at cost when it pays", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      const id = await submitted(tx, owner);
      expect((await tx.select({ trial: numberRegistrations.trial }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.trial).toBe(true);
      await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000004" }));
      const phoneNumberId = await buy(tx, owner.businessId, claimId);
      expect((await tx.select({ status: numberTrials.status, verifiedPhone: numberTrials.verifiedPhone }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId)))[0]).toEqual({ status: "active", verifiedPhone: null });
      expect((await tx.select({ reason: phoneNumbers.reclaimReason }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]?.reason).toBe("trial");
      expect(await tx.select({ id: businessNumberCharges.id }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId))).toEqual([]);
      const refusal = async (phone: string) => await as(tx, "lobbystack_worker", async (db) => await withBusinessTransaction(db, { businessId: owner.businessId, actorType: "worker" }, async (inner) => await transferNumberRefusalInTransaction(inner, { businessId: owner.businessId, phone })));
      expect(await refusal("+33612345678")).toBeNull();
      expect(await refusal("+4915112345678")).toBe("trial_transfer_us_canada_only");
      await as(tx, "lobbystack_worker", async (db) => await withBusinessTransaction(db, { businessId: owner.businessId, actorType: "worker" }, async (inner) => await convertNumberTrialInTransaction(inner, { businessId: owner.businessId })));
      expect((await tx.select({ billedAtCost: businessNumberCharges.billedAtCost, price: businessNumberCharges.monthlyPriceCents }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId)))[0]).toEqual({ billedAtCost: true, price: 135 });
    });
  });

  it("waits for a plan when the trial was used since, and picks another number after a failed purchase", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      const id = await submitted(tx, owner);
      await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      await tx.insert(numberTrials).values({ businessId: owner.businessId, userId: owner.userId, status: "ended" });
      expect(await as(tx, "lobbystack_worker", async (db) => await outcome(reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000005" })))).toBe("trial_already_used");
      await tx.delete(numberTrials).where(eq(numberTrials.businessId, owner.businessId));
      await tx.update(billingAccounts).set({ plan: "pro", subscriptionState: "active" }).where(eq(billingAccounts.businessId, owner.businessId));
      const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000005" }));
      await as(tx, "lobbystack_worker", async (db) => { await claimNumberProvisioning({ db }, { businessId: owner.businessId, claimId }); await failNumberProvisioning({ db }, { businessId: owner.businessId, claimId, unavailable: true }); });
      expect(await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }))).not.toBeNull();
      expect(await tx.select({ id: outboxMessages.id }).from(outboxMessages).where(and(eq(outboxMessages.businessId, owner.businessId), eq(outboxMessages.topic, "numberRegistration.purchase")))).toHaveLength(2);
      const second = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000006" }));
      expect(second).not.toBe(claimId);
    });
  });
});
