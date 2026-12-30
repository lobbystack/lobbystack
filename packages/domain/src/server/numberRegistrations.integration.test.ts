import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { billingAccounts, businesses, businessNotifications, businessNumberCharges, createDatabaseClient, numberRegistrations, numberTrials, onboardingNumberClaimEvents, onboardingPhoneVerifications, outboxMessages, partnerBillingAccounts, partnerLifecycles, partnerNumberCharges, phoneNumbers, productEvents, users, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { forgetCachedBrands } from "./brands";
import { openPartnerBusiness } from "./businessAccess";
import { applyNumberRegistrationState, approvedNumberRegistration, assertNumberRegistrationCountry, beginNumberRegistration, dueNumberRegistrations, failStaleNumberRegistrationSubmissions, listNumberRegistrations, NUMBER_REGISTRATION_MAX_REVIEW_MS, NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS, NUMBER_REGISTRATION_SYNC_INTERVAL_MS, numberRegistrationToSync, purchaseRegistrationFor, recordNumberRegistrationSubmitted, reserveRegisteredNumberClaim } from "./numberRegistrations";
import { recordPartnerTierBilling } from "./partnerNumbers";
import { acceptPartnerInvitation, createPartnerBusiness, deletePartnerBusiness, hashPartnerToken, invitePartnerMember, signUpPartner, type PartnerMemberActor } from "./partners";
import { claimNumberProvisioning, completeNumberProvisioning, failNumberProvisioning } from "./phoneNumbers";
import { convertNumberTrialInTransaction, transferNumberRefusalInTransaction } from "./numberTrials";
import { checkOnboardingPhoneVerificationCode, startOnboardingPhoneVerification } from "./phoneVerification";
import { acceptInvitation, createBusiness } from "./tenancy";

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

// A listed country opens only when its carrier has credentials, so the test env gives Twilio some.
const registrationEnv = {
  NUMBER_REGISTRATION_COUNTRIES: "FR,DE,ES",
  TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
  TWILIO_AUTH_TOKEN: "test-token",
  HOST_FREE_NUMBER_TRIALS_ENABLED: "true",
  DEPLOYMENT_MODE: "cloud",
  PARTNER_SIGNUP: "open",
  PARTNER_BASE_DOMAIN: "portal.example.test",
  APP_BASE_URL: "https://desk.example.test",
  MARKETING_HOSTS: "",
  EMAIL_FROM: "Front Desk <no-reply@desk.example.test>",
};
const previousEnv = Object.fromEntries(Object.keys(registrationEnv).map((name) => [name, process.env[name]]));
beforeEach(() => { Object.assign(process.env, registrationEnv); });
afterEach(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  forgetCachedBrands();
});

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

/** A refusal's public code and its reason. */
async function refusal(run: Promise<unknown>): Promise<{ code: unknown; reason: unknown } | "ok"> {
  return await run.then(() => "ok" as const, (error: { code?: unknown; reason?: unknown }) => ({ code: error.code, reason: error.reason }));
}

async function outcome(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "ok";
  } catch (error) {
    // A neutral refusal's reason, which only logs and telemetry see, or the error's code.
    return (error as { reason?: string; code?: string }).reason ?? (error as { code?: string }).code ?? String(error);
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

/** A random French mobile, so tests running at once never share one. */
function frenchMobile(): string {
  return `+336${String(Math.floor(Math.random() * 100_000_000)).padStart(8, "0")}`;
}

/** The owner verified this mobile by text at the phone step, where the lookup called it a mobile, as a free trial needs. */
async function verifyMobile(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, phone = frenchMobile(), countryCode = "FR"): Promise<string> {
  await tx.update(users).set({ phone, phoneVerifiedAt: new Date() }).where(eq(users.id, owner.userId));
  await tx.insert(onboardingPhoneVerifications).values({ businessId: owner.businessId, userId: owner.userId, phoneE164: phone, countryCode, lineType: "mobile", status: "approved", approvedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), requestFingerprint: "test" });
  return phone;
}

/** The request a French owner's browser sends: its time zone and its device cookie's hash. */
const request = (deviceHash: string = randomUUID()) => ({ browserTimezone: PARIS, deviceHash });

/** Starts a French registration as the dashboard's route does, before anything reaches the carrier. */
async function begin(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, options: { deviceHash?: string; monthlyPriceCents?: number } = {}) {
  return await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...owner, countryCode: "FR", carrier: "twilio", selection: { areaCode: "1", preferredE164: "+33100000001" }, monthlyPriceCents: options.monthlyPriceCents ?? 135, ...request(options.deviceHash) }));
}

/** Opens and submits a French registration, as the dashboard's route does once the carrier accepted it. */
async function submitted(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, options: { deviceHash?: string } = {}) {
  const { id } = await begin(tx, owner, options);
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
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]?.stage).toBe("complete");
      expect(await tx.select({ name: productEvents.name }).from(productEvents).where(and(eq(productEvents.businessId, owner.businessId), eq(productEvents.name, "billing.number_registration_submitted")))).toHaveLength(1);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...owner, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("number_registration_exists");
      expect(await as(tx, "lobbystack_app", async (db) => await listNumberRegistrations({ db }, owner))).toEqual([expect.objectContaining({ id, countryCode: "FR", status: "in_review", rejectedFields: [] })]);
    });
  });

  it("refuses a paying business's registration when the carrier's price couldn't be read, since the add-on would never bill it", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...owner, countryCode: "FR", carrier: "twilio", selection: {} })))).toBe("number_price_unavailable");
      expect(await tx.select({ id: numberRegistrations.id }).from(numberRegistrations).where(eq(numberRegistrations.businessId, owner.businessId))).toEqual([]);
    });
  });

  it("refuses with the same neutral code on Free, for a country this deployment didn't open, and outside the workspace's country", async () => {
    await rollbackTest(async (tx) => {
      const free = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      // Free starts a trial only for a number cheap enough to give away.
      await verifyMobile(tx, free);
      expect(await outcome(begin(tx, free, { monthlyPriceCents: 2500 }))).toBe("trial_not_available");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...free, countryCode: "FR", carrier: "twilio", selection: {}, ...request() })))).toBe("trial_not_available");
      const unsubscribed = await frenchBusiness(tx, { plan: "pro", subscriptionState: "active" }, false);
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...unsubscribed, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("extra_numbers_subscription_required");
      const paying = await frenchBusiness(tx);
      // The response's code is the same for each; the reason, for logs and telemetry only, says which check refused.
      expect(await as(tx, "lobbystack_app", async (db) => await refusal(beginNumberRegistration({ db }, { ...paying, countryCode: "IT", carrier: "telnyx", selection: {} })))).toEqual({ code: "number_registration_unavailable", reason: "number_country_unavailable" });
      expect(await as(tx, "lobbystack_app", async (db) => await refusal(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "IT", browserTimezone: PARIS })))).toEqual({ code: "number_registration_unavailable", reason: "number_country_unavailable" });
      expect(await as(tx, "lobbystack_app", async (db) => await refusal(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "DE", browserTimezone: PARIS })))).toEqual({ code: "number_registration_unavailable", reason: "number_country_mismatch" });
      expect(await as(tx, "lobbystack_app", async (db) => await refusal(assertNumberRegistrationCountry({ db }, { ...paying, countryCode: "FR", browserTimezone: PARIS, ipCountry: "IR" })))).toEqual({ code: "number_registration_unavailable", reason: "number_country_restricted" });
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

  it("fails a registration the carrier no longer has, tells the business, and stops reading it", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const id = await submitted(tx, owner);
      const later = new Date(Date.now() + NUMBER_REGISTRATION_SYNC_INTERVAL_MS + 60_000);
      expect(await as(tx, "lobbystack_worker", async (db) => await dueNumberRegistrations({ db }, { businessId: owner.businessId, now: later }))).toEqual([id]);
      expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "missing" } }))).toBe("failed");
      expect(await as(tx, "lobbystack_worker", async (db) => await dueNumberRegistrations({ db }, { businessId: owner.businessId, now: later }))).toEqual([]);
      expect(await as(tx, "lobbystack_worker", async (db) => await numberRegistrationToSync({ db }, { businessId: owner.businessId, registrationId: id }))).toBeNull();
      const [row] = await tx.select({ status: numberRegistrations.status, decidedAt: numberRegistrations.decidedAt, rejectedFields: numberRegistrations.rejectedFields }).from(numberRegistrations).where(eq(numberRegistrations.id, id));
      expect(row).toEqual({ status: "failed", decidedAt: expect.any(Date), rejectedFields: [] });
      const open = await tx.select({ kind: businessNotifications.kind }).from(businessNotifications).where(and(eq(businessNotifications.businessId, owner.businessId), sql`${businessNotifications.resolvedAt} is null`));
      expect(open).toEqual([{ kind: "number_registration_rejected" }]);
      // The business can submit again.
      expect((await begin(tx, owner)).id).not.toBe(id);
    });
  });

  it("fails a submission cut off before review, so the sweep stops listing its business", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const { id } = await begin(tx, owner);
      const openBusinesses = async () => {
        await tx.execute(sql`set local session authorization lobbystack_dispatcher`);
        await tx.execute(sql`select set_config('app.actor_type', 'dispatcher', true)`);
        try {
          return (await tx.execute<{ business_id: string }>(sql`select business_id from app.list_open_number_registration_businesses()`)).rows.map((row) => row.business_id);
        } finally {
          await tx.execute(sql`reset session authorization`);
          await tx.execute(sql`select set_config('app.actor_type', '', true)`);
        }
      };
      const fail = async (afterMs: number) => await as(tx, "lobbystack_worker", async (db) => await failStaleNumberRegistrationSubmissions({ db }, { businessId: owner.businessId, now: new Date(Date.now() + afterMs) }));
      expect(await openBusinesses()).toContain(owner.businessId);
      // A submission still within its time is left to the request that opened it.
      expect(await fail(NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS - 60_000)).toBe(0);
      expect(await fail(NUMBER_REGISTRATION_SUBMIT_TIMEOUT_MS + 60_000)).toBe(1);
      expect((await tx.select({ status: numberRegistrations.status }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.status).toBe("failed");
      expect(await openBusinesses()).not.toContain(owner.businessId);
      // The request that opened it, if it ever comes back, finds it no longer being submitted.
      await expect(as(tx, "lobbystack_app", async (db) => await recordNumberRegistrationSubmitted({ db }, { ...owner, registrationId: id, registration: carrierRegistration }))).rejects.toThrow("no longer being submitted");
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

  it("refuses a trial registration, before anything reaches the carrier, without a mobile verified in the number's country", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      expect(await outcome(begin(tx, owner))).toBe("trial_phone_missing");
      // A mobile from another country than the number's, or a line the lookup didn't call a mobile.
      await verifyMobile(tx, owner, "+4915112345678", "DE");
      expect(await outcome(begin(tx, owner))).toBe("phone_country_mismatch");
      const landline = frenchMobile();
      await tx.update(users).set({ phone: landline, phoneVerifiedAt: new Date() }).where(eq(users.id, owner.userId));
      await tx.insert(onboardingPhoneVerifications).values({ businessId: owner.businessId, userId: owner.userId, phoneE164: landline, countryCode: "FR", lineType: "landline", status: "approved", approvedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), requestFingerprint: "test" });
      expect(await outcome(begin(tx, owner))).toBe("trial_phone_missing");
      // Every one is neutral to the caller.
      const refused = await begin(tx, owner).catch((error: unknown) => error as { code?: string; message?: string });
      expect(refused).toMatchObject({ code: "phone_not_accepted" });
      expect(await tx.select({ id: numberRegistrations.id }).from(numberRegistrations).where(eq(numberRegistrations.businessId, owner.businessId))).toEqual([]);
    });
  });

  it("refuses a trial registration when the workspace, the person, the phone or the device already had a trial", async () => {
    await rollbackTest(async (tx) => {
      // The phone backed a trial in another workspace.
      const phoneOwner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      const phone = await verifyMobile(tx, phoneOwner);
      const elsewhere = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await tx.insert(numberTrials).values({ businessId: elsewhere.businessId, userId: elsewhere.userId, verifiedPhone: phone, status: "ended" });
      expect(await outcome(begin(tx, phoneOwner))).toBe("trial_already_used");
      // The person started a trial in another workspace.
      const person = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await verifyMobile(tx, person);
      const other = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await tx.insert(numberTrials).values({ businessId: other.businessId, userId: person.userId, status: "ended" });
      expect(await outcome(begin(tx, person))).toBe("trial_already_used");
      // The workspace had a trial.
      const workspace = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await verifyMobile(tx, workspace);
      await tx.insert(numberTrials).values({ businessId: workspace.businessId, userId: workspace.userId, status: "ended" });
      expect(await outcome(begin(tx, workspace))).toBe("trial_already_used");
      // The device started a trial in the last 30 days.
      const device = randomUUID();
      const deviceOwner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await verifyMobile(tx, deviceOwner);
      const third = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await tx.insert(numberTrials).values({ businessId: third.businessId, userId: third.userId, deviceHash: device, status: "ended" });
      expect(await outcome(begin(tx, deviceOwner, { deviceHash: device }))).toBe("trial_device_limited");
    });
  });

  it("gives a business on Free its trial number with a fresh mobile verified in the number's country, transfers calls only to it, and starts billing at cost when it pays", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      const mobile = await verifyMobile(tx, owner);
      const device = randomUUID();
      const id = await submitted(tx, owner, { deviceHash: device });
      expect((await tx.select({ trial: numberRegistrations.trial }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.trial).toBe(true);
      await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000004" }));
      const phoneNumberId = await buy(tx, owner.businessId, claimId);
      expect((await tx.select({ status: numberTrials.status, verifiedPhone: numberTrials.verifiedPhone, deviceHash: numberTrials.deviceHash }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId)))[0]).toEqual({ status: "active", verifiedPhone: mobile, deviceHash: device });
      expect((await tx.select({ reason: phoneNumbers.reclaimReason }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]?.reason).toBe("trial");
      expect(await tx.select({ id: businessNumberCharges.id }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId))).toEqual([]);
      const refusal = async (phone: string) => await as(tx, "lobbystack_worker", async (db) => await withBusinessTransaction(db, { businessId: owner.businessId, actorType: "worker" }, async (inner) => await transferNumberRefusalInTransaction(inner, { businessId: owner.businessId, phone })));
      // As every trial: calls transfer only to the mobile that backs it.
      expect(await refusal(mobile)).toBeNull();
      expect(await refusal(frenchMobile())).toBe("trial_transfer_locked");
      await as(tx, "lobbystack_worker", async (db) => await withBusinessTransaction(db, { businessId: owner.businessId, actorType: "worker" }, async (inner) => await convertNumberTrialInTransaction(inner, { businessId: owner.businessId })));
      expect((await tx.select({ billedAtCost: businessNumberCharges.billedAtCost, price: businessNumberCharges.monthlyPriceCents }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId)))[0]).toEqual({ billedAtCost: true, price: 135 });
    });
  });

  it("waits for a plan when the trial was used since, and picks another number after a failed purchase", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await verifyMobile(tx, owner);
      const id = await submitted(tx, owner);
      await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: owner.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
      const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: owner.businessId, registrationId: id }));
      // The phone's verification goes away before the purchase: the claim checks it again, and waits.
      await tx.update(onboardingPhoneVerifications).set({ status: "canceled" }).where(eq(onboardingPhoneVerifications.businessId, owner.businessId));
      expect(await as(tx, "lobbystack_worker", async (db) => await outcome(reserveRegisteredNumberClaim({ db }, { businessId: owner.businessId, registration: approved!, e164: "+33100000005" })))).toBe("phone_verification_required");
      await tx.update(onboardingPhoneVerifications).set({ status: "approved" }).where(eq(onboardingPhoneVerifications.businessId, owner.businessId));
      // A trial used since the submission waits for a plan.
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

  it("verifies a French mobile at the phone step for a registration country's trial, and refuses another country's or an internet number", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      const verify = { lookupLineType: async () => "mobile", sendCode: async () => ({ sid: "VE-test" }), checkCode: async () => "approved" };
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: "+4915112345678", countryCode: "DE" }, verify)))).toBe("phone_country_mismatch");
      expect(await as(tx, "lobbystack_app", async (db) => await outcome(startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: frenchMobile(), countryCode: "FR" }, { ...verify, lookupLineType: async () => "nonFixedVoip" })))).toBe("phone_voip_refused");
      const mobile = frenchMobile();
      const { attemptId } = await as(tx, "lobbystack_app", async (db) => await startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: mobile, countryCode: "FR" }, verify));
      expect(await as(tx, "lobbystack_app", async (db) => await checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify))).toMatchObject({ approved: true });
      const { id } = await begin(tx, owner);
      expect((await tx.select({ trial: numberRegistrations.trial }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.trial).toBe(true);
    });
  });

  it("asks a paying business for no mobile, as before", async () => {
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx);
      const { id } = await begin(tx, owner);
      expect((await tx.select({ trial: numberRegistrations.trial }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.trial).toBe(false);
    });
  });

  it("refuses a free trial registration by default when HOST_FREE_NUMBER_TRIALS_ENABLED is unset", async () => {
    delete process.env.HOST_FREE_NUMBER_TRIALS_ENABLED;
    await rollbackTest(async (tx) => {
      const owner = await frenchBusiness(tx, { plan: "free_cloud", subscriptionState: "active" });
      await verifyMobile(tx, owner);
      expect(await outcome(begin(tx, owner))).toBe("trial_not_available");
      expect(await tx.select({ id: numberRegistrations.id }).from(numberRegistrations).where(eq(numberRegistrations.businessId, owner.businessId))).toEqual([]);
    });
  });

  describe("partner-managed businesses", () => {
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");

    async function partnerFixture(tx: DatabaseTransaction, options: { tierBilling?: boolean; paidTier?: boolean; onboardingStage?: string } = {}) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('test:partner_tier_billing', 0))`);
      const partnerOwnerId = randomUUID();
      const partnerMemberId = randomUUID();
      const businessOwnerId = randomUUID();
      const partnerOwnerEmail = `${partnerOwnerId}@example.invalid`;
      const partnerMemberEmail = `${partnerMemberId}@example.invalid`;
      const businessOwnerEmail = `${businessOwnerId}@example.invalid`;
      await tx.insert(users).values([
        { id: partnerOwnerId, email: partnerOwnerEmail, normalizedEmail: partnerOwnerEmail, name: "Partner Owner", emailVerified: true },
        { id: partnerMemberId, email: partnerMemberEmail, normalizedEmail: partnerMemberEmail, name: "Partner Member", emailVerified: true },
        { id: businessOwnerId, email: businessOwnerEmail, normalizedEmail: businessOwnerEmail, name: "French Owner", emailVerified: true },
      ]);
      const { partnerId } = await as(tx, "lobbystack_app", async (db) => await signUpPartner({ db }, { userId: partnerOwnerId, email: partnerOwnerEmail, emailVerified: true, name: `Acme ${randomUUID().slice(0, 8)}` }));
      const ownerActor: PartnerMemberActor = { kind: "member", partnerId, userId: partnerOwnerId, role: "owner" };
      const { invitationId: memberInviteId } = await as(tx, "lobbystack_app", async (db) => await invitePartnerMember({ db }, ownerActor, { email: partnerMemberEmail, role: "member" }));
      const [memberInviteMail] = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.aggregateId, memberInviteId), eq(outboxMessages.topic, "email.send")));
      const memberToken = new URL(String(memberInviteMail!.payload.url)).searchParams.get("token")!;
      await as(tx, "lobbystack_app", async (db) => await acceptPartnerInvitation({ db }, { userId: partnerMemberId, tokenHash: hashPartnerToken(memberToken), email: partnerMemberEmail, emailVerified: true }));
      const { businessId, invitationId: ownerInviteId } = await as(tx, "lobbystack_app", async (db) => await createPartnerBusiness({ db }, ownerActor, { name: `Boulangerie ${randomUUID().slice(0, 8)}`, timezone: PARIS, businessType: "bakery", accessLevel: "full", ownerEmail: businessOwnerEmail }));
      const [ownerInviteMail] = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.aggregateId, ownerInviteId), eq(outboxMessages.topic, "email.send")));
      const ownerToken = new URL(String(ownerInviteMail!.payload.url)).searchParams.get("token")!;
      await as(tx, "lobbystack_app", async (db) => await acceptInvitation({ db }, { userId: businessOwnerId, tokenHash: hash(ownerToken), email: businessOwnerEmail, emailVerified: true }));
      await tx.update(businesses).set({ onboardingStage: options.onboardingStage ?? "complete", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      await as(tx, "lobbystack_worker", async (db) => await recordPartnerTierBilling({ db }, { enabled: options.tierBilling ?? true }));
      if (options.paidTier ?? true) {
        await tx.insert(partnerBillingAccounts).values({ partnerId, billingKey: `partner:${partnerId}`, tier: "starter", subscriptionState: "active", includedNumbers: 1, poolVoiceSeconds: 30_000, poolChats: 500 })
          .onConflictDoUpdate({ target: partnerBillingAccounts.partnerId, set: { tier: "starter", subscriptionState: "active", includedNumbers: 1, updatedAt: new Date() } });
      }
      await as(tx, "lobbystack_app", async (db) => await openPartnerBusiness({ db }, { userId: partnerMemberId, businessId, partnerId }));
      return { partnerId, ownerActor, partnerMember: { userId: partnerMemberId, businessId }, businessOwner: { userId: businessOwnerId, businessId }, businessId };
    }

    it("lets a partner member submit and provision an international registration under a paid tier, recording partner_number_charges instead of business_number_charges", async () => {
      await rollbackTest(async (tx) => {
        const fixture = await partnerFixture(tx);
        // Partner members are not locked to their own browser country, so one in Toronto can register a French number.
        const countryCheck = await as(tx, "lobbystack_app", async (db) => await assertNumberRegistrationCountry({ db }, { ...fixture.partnerMember, countryCode: "FR", browserTimezone: "America/Toronto" }));
        expect(countryCheck).toEqual({ partnerBusiness: true });
        const { id } = await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...fixture.partnerMember, countryCode: "FR", carrier: "twilio", selection: { areaCode: "1", preferredE164: "+33100000021" }, monthlyPriceCents: 135, browserTimezone: "America/Toronto" }));
        await as(tx, "lobbystack_app", async (db) => await recordNumberRegistrationSubmitted({ db }, { ...fixture.partnerMember, registrationId: id, registration: carrierRegistration }));
        // Partner businesses never expose the host's carrier price in listNumberRegistrations.
        expect(await as(tx, "lobbystack_app", async (db) => await listNumberRegistrations({ db }, fixture.partnerMember))).toEqual([expect.objectContaining({ id, countryCode: "FR", status: "in_review", monthlyPriceCents: null })]);
        expect(await as(tx, "lobbystack_app", async (db) => await listNumberRegistrations({ db }, fixture.businessOwner))).toEqual([expect.objectContaining({ id, countryCode: "FR", status: "in_review", monthlyPriceCents: null })]);
        // Approval reserves a partner-member claim and buys under the partner's bundle.
        expect(await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: fixture.businessId, registrationId: id, state: { status: "approved", flagged: [] } }))).toBe("approved");
        const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: fixture.businessId, registrationId: id }));
        const claimId = await as(tx, "lobbystack_worker", async (db) => await reserveRegisteredNumberClaim({ db }, { businessId: fixture.businessId, registration: approved!, e164: "+33100000021" }));
        const [claimRow] = await tx.select({ byPartnerMember: onboardingNumberClaimEvents.byPartnerMember, selection: onboardingNumberClaimEvents.selectionContext }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, claimId));
        expect(claimRow).toMatchObject({ byPartnerMember: true, selection: expect.objectContaining({ countryCode: "FR", registrationId: id, trial: false }) });
        // Provisioning counts for the partner, records partner_number_charges, and skips business_number_charges.
        const phoneNumberId = await as(tx, "lobbystack_worker", async (db) => {
          const taken = await claimNumberProvisioning({ db }, { businessId: fixture.businessId, claimId });
          expect(taken?.countsForPartner).toBe(true);
          return await completeNumberProvisioning({ db }, { businessId: fixture.businessId, claimId, carrier: "twilio", e164: taken!.e164, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test", monthlyCostCents: 135 });
        });
        expect(await tx.select({ partnerId: partnerNumberCharges.partnerId, monthlyCostCents: partnerNumberCharges.monthlyCostCents }).from(partnerNumberCharges).where(eq(partnerNumberCharges.phoneNumberId, phoneNumberId))).toEqual([{ partnerId: fixture.partnerId, monthlyCostCents: 135 }]);
        expect(await tx.select({ id: businessNumberCharges.id }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, phoneNumberId))).toEqual([]);
      });
    });

    it("lets the partner business's own French owner register in FR while keeping them locked to their country", async () => {
      await rollbackTest(async (tx) => {
        const fixture = await partnerFixture(tx);
        expect(await as(tx, "lobbystack_app", async (db) => await refusal(assertNumberRegistrationCountry({ db }, { ...fixture.businessOwner, countryCode: "DE", browserTimezone: PARIS })))).toEqual({ code: "number_registration_unavailable", reason: "number_country_mismatch" });
        expect(await as(tx, "lobbystack_app", async (db) => await assertNumberRegistrationCountry({ db }, { ...fixture.businessOwner, countryCode: "FR", browserTimezone: PARIS }))).toEqual({ partnerBusiness: true });
        const { id } = await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...fixture.businessOwner, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135, browserTimezone: PARIS }));
        expect(id).toBeTruthy();
      });
    });

    it("refuses a partner business on Free tier, without tier billing, before onboarding completes, or when paused", async () => {
      await rollbackTest(async (tx) => {
        const freePartner = await partnerFixture(tx, { paidTier: false });
        expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...freePartner.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("partner_number_limit_reached");
        expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...freePartner.businessOwner, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135, browserTimezone: PARIS })))).toBe("partner_number_limit_reached");

        const noTierBilling = await partnerFixture(tx, { tierBilling: false, paidTier: true });
        expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...noTierBilling.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("partner_numbers_unavailable");

        const notOnboarded = await partnerFixture(tx, { onboardingStage: "verify_phone" });
        expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...notOnboarded.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("invalid_onboarding_stage");

        const paused = await partnerFixture(tx);
        await tx.insert(partnerLifecycles).values({ partnerId: paused.partnerId, state: "paused", since: new Date(), tierEndedAt: new Date() });
        expect(await as(tx, "lobbystack_app", async (db) => await outcome(beginNumberRegistration({ db }, { ...paused.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 })))).toBe("partner_numbers_unavailable");
      });
    });

    it("refuses approval-time claim reservation if the partner's tier lapses or pauses during carrier review", async () => {
      await rollbackTest(async (tx) => {
        const fixture = await partnerFixture(tx);
        const { id } = await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...fixture.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 }));
        await as(tx, "lobbystack_app", async (db) => await recordNumberRegistrationSubmitted({ db }, { ...fixture.partnerMember, registrationId: id, registration: carrierRegistration }));
        await as(tx, "lobbystack_worker", async (db) => await applyNumberRegistrationState({ db }, { businessId: fixture.businessId, registrationId: id, state: { status: "approved", flagged: [] } }));
        const approved = await as(tx, "lobbystack_worker", async (db) => await approvedNumberRegistration({ db }, { businessId: fixture.businessId, registrationId: id }));
        // Partner tier drops to Free while Twilio was reviewing.
        await tx.update(partnerBillingAccounts).set({ tier: "free", subscriptionState: "canceled", includedNumbers: 0 }).where(eq(partnerBillingAccounts.partnerId, fixture.partnerId));
        expect(await as(tx, "lobbystack_worker", async (db) => await outcome(reserveRegisteredNumberClaim({ db }, { businessId: fixture.businessId, registration: approved!, e164: "+33100000022" })))).toBe("partner_number_limit_reached");
        // Partner lifecycle pauses while on a tier.
        await tx.update(partnerBillingAccounts).set({ tier: "starter", subscriptionState: "active", includedNumbers: 1 }).where(eq(partnerBillingAccounts.partnerId, fixture.partnerId));
        await tx.insert(partnerLifecycles).values({ partnerId: fixture.partnerId, state: "paused", since: new Date(), tierEndedAt: new Date() });
        expect(await as(tx, "lobbystack_worker", async (db) => await outcome(reserveRegisteredNumberClaim({ db }, { businessId: fixture.businessId, registration: approved!, e164: "+33100000022" })))).toBe("partner_numbers_unavailable");
      });
    });

    it("queues carrier registration discard when a partner deletes a business with a registration", async () => {
      await rollbackTest(async (tx) => {
        const fixture = await partnerFixture(tx);
        const { id } = await as(tx, "lobbystack_app", async (db) => await beginNumberRegistration({ db }, { ...fixture.partnerMember, countryCode: "FR", carrier: "twilio", selection: {}, monthlyPriceCents: 135 }));
        await as(tx, "lobbystack_app", async (db) => await recordNumberRegistrationSubmitted({ db }, { ...fixture.partnerMember, registrationId: id, registration: carrierRegistration }));
        await as(tx, "lobbystack_app", async (db) => await deletePartnerBusiness({ db }, fixture.ownerActor, { businessId: fixture.businessId }));
        const discards = await tx.select({ topic: outboxMessages.topic, dedupeKey: outboxMessages.dedupeKey, payload: outboxMessages.payload }).from(outboxMessages).where(eq(outboxMessages.topic, "numberRegistration.discard"));
        expect(discards.filter((job) => job.dedupeKey === `number-registration:${id}:discard-deleted`)).toEqual([
          { topic: "numberRegistration.discard", dedupeKey: `number-registration:${id}:discard-deleted`, payload: { carrier: "twilio", registrationId: carrierRegistration.registrationId, endUserId: carrierRegistration.endUserId, addressId: carrierRegistration.addressId, documentIds: carrierRegistration.documentIds } },
        ]);
      });
    });
  });
});
