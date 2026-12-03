import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { agents, billingAccounts, businessMemberships, businesses, businessNotifications, createDatabaseClient, numberTrials, numberWaitlist, onboardingNumberClaimEvents, onboardingPhoneVerifications, outboxMessages, phoneNumbers, productEvents, users, withBusinessTransaction, type Database, type DatabaseTransaction, defaultAgentIdOf } from "@lobbystack/db";

import { numberTrialUsedInTransaction, pruneNumberTrialMarks, convertNumberTrialInTransaction, enqueueRefusedCallForwardRefresh, getNumberTrialState, onboardingNumberTrialOutlook, postNumberReleasedInTransaction, sweepNumberReleases, isNumberTrialEnded, joinNumberWaitlist, keepBusinessNumbersInTransaction, loadNumberTrialEmail, markNumberTrialMinutesExhausted, numberStepRedirect, refreshStaleRefusedCallForwards, resolveNumberFallback, resolveRefusedCallForward, sweepNumberTrial } from "./numberTrials";
import { claimNumberProvisioning, completeNumberProvisioning, failNumberProvisioning, offerBusinessNumbers, reserveOnboardingNumberClaim, searchBusinessNumberInventory, skipOnboardingNumber } from "./phoneNumbers";
import { checkOnboardingPhoneVerificationCode, startOnboardingPhoneVerification } from "./phoneVerification";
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

const claimTokenSecret = "number-trial-test-secret";
// The browser time zone the dashboard sends, in Canada like these owners.
const toronto = "America/Toronto";
const ownerPhone = "+14165550111";
const trialNumber = "+14165550123";
const verify = { lookupLineType: async () => "mobile", sendCode: async () => ({ sid: "VE-test" }), checkCode: async () => "approved" };
const inventory = { listAvailablePhoneNumbers: async () => [{ phoneE164: trialNumber, countryCode: "CA", capabilities: { sms: false, voice: true } }] };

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

describe.skipIf(!testUrl)("free trial numbers against dedicated PostgreSQL roles", () => {
  it("refuses with a 403 when the person lost access after the request checked it, not a server error", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Trial clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      const outsider = randomUUID();
      await tx.insert(users).values({ id: outsider, email: `${outsider}@example.invalid`, normalizedEmail: `${outsider}@example.invalid` });
      const check = (person: string) => as(tx, "lobbystack_app", (db) => withBusinessTransaction(db, { userId: person, businessId, actorType: "operator" }, (inner) => numberTrialUsedInTransaction(inner, { userId: person, businessId })));
      await expect(check(userId)).resolves.toBe(false);
      // Someone the request let in, whose membership went before the trial check ran, as when a test's cleanup deletes the business mid-request.
      await expect(check(outsider)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });
  });

  it("runs a trial from the verified phone to the end of day 14, then keeps the number when the owner pays", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Trial clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "verify_phone", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto };

      // A direct owner has no phone step, so the number step never sends them to one.
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false }))).toBeNull();

      // An owner who verified a mobile before the phone step left still claims with it.
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: ownerPhone, countryCode: "CA" }, verify));
      expect(await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify))).toMatchObject({ approved: true });
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, businessId)))[0]?.stage).toBe("phone_number");
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toEqual({ status: "available" });
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false }))).toBeNull();

      // The number they pick is a trial, and the worker buys it.
      const claimId = await as(tx, "lobbystack_app", async (db) => {
        const search = await searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory);
        expect(search.trial).toBe(true);
        return await reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-1" });
      });
      const phoneNumberId = await as(tx, "lobbystack_worker", async (db) => {
        expect(await claimNumberProvisioning({ db }, { businessId, claimId })).toBeTruthy();
        return await completeNumberProvisioning({ db }, { businessId, claimId, e164: trialNumber, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test", smsUrl: "https://example.invalid/sms" });
      });
      const [trial] = await tx.select({ id: numberTrials.id, status: numberTrials.status, endsAt: numberTrials.endsAt }).from(numberTrials).where(eq(numberTrials.businessId, businessId));
      expect(trial?.status).toBe("active");
      // The attribution question follows the number; the plans come after Meet your agent.
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, businessId)))[0]?.stage).toBe("attribution");
      expect((await tx.select({ reason: phoneNumbers.reclaimReason }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]?.reason).toBe("trial");
      expect((await tx.select({ transferNumber: agents.transferNumber }).from(agents).where(eq(agents.businessId, businessId)))[0]?.transferNumber).toBe(ownerPhone);
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toMatchObject({ status: "active", e164: trialNumber, minutesExhausted: false });
      // Once onboarding is done, a workspace with a number has nothing to do on the number step.
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: true }))).toBe("/");
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false }))).toBeNull();

      // A second workspace for the same owner doesn't offer another free number.
      await tx.execute(sql`set local role lobbystack_app`);
      const second = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Second clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ deploymentMode: "cloud" }).where(eq(businesses.id, second.businessId));
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { userId, businessId: second.businessId, browserTimezone: toronto }))).toEqual({ status: "none" });

      // Out of minutes: calls ring the owner, who gets one email about it.
      expect(await as(tx, "lobbystack_worker", db => markNumberTrialMinutesExhausted({ db }, { businessId }))).toBe(true);
      expect(await as(tx, "lobbystack_worker", db => resolveNumberFallback({ db }, { businessId, e164: trialNumber }))).toEqual({ action: "forward", to: ownerPhone });
      expect(await as(tx, "lobbystack_worker", db => loadNumberTrialEmail({ db }, { businessId, trialId: trial!.id, email: "minutes_out" }))).toMatchObject({ to: `${userId}@example.invalid`, firstName: "Sam", trialNumber, forwardTo: ownerPhone, callsAnswered: 0 });

      // The day after the trial ends, the number stops answering and the day-15 email goes out.
      const dayAfter = new Date(trial!.endsAt!.getTime() + 26 * 3_600_000);
      expect(await as(tx, "lobbystack_worker", db => sweepNumberTrial({ db }, { businessId, now: dayAfter }))).toEqual({ ended: true, emails: ["ended"] });
      expect(await as(tx, "lobbystack_worker", db => isNumberTrialEnded({ db }, { businessId }))).toBe(true);
      expect(await as(tx, "lobbystack_worker", db => resolveNumberFallback({ db }, { businessId, e164: trialNumber }))).toEqual({ action: "reject" });
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, now: dayAfter }))).toEqual({ status: "ended", e164: trialNumber });
      const topics = (await tx.select({ topic: outboxMessages.topic }).from(outboxMessages).where(eq(outboxMessages.businessId, businessId))).map(row => row.topic);
      expect(topics.filter(topic => topic === "numberTrial.sendEmail")).toHaveLength(2);
      expect(topics.filter(topic => topic === "phoneNumber.route")).toHaveLength(2);

      // Paying keeps the number and clears its release.
      await as(tx, "lobbystack_worker", db => withBusinessTransaction(db, { businessId, actorType: "worker" }, inner => keepBusinessNumbersInTransaction(inner, { businessId })));
      expect((await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.id, trial!.id)))[0]?.status).toBe("converted");
      expect((await tx.select({ reason: phoneNumbers.reclaimReason, at: phoneNumbers.reclaimScheduledAt }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]).toEqual({ reason: null, at: null });
    });
  });

  it("starts a trial without a text when the email is verified and the network is clean", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      const network = "network-without-sms";
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "No-text clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "verify_phone", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto };

      // The phone step has nothing to do: a verified email and a known network
      // are enough, so the number step opens directly.
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false, ipHash: network, ipCountry: "CA" }))).toBeNull();
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toEqual({ status: "available" });
      // The phone step passes on to the number step, as the dashboard does.
      await tx.update(businesses).set({ onboardingStage: "phone_number" }).where(eq(businesses.id, businessId));

      // The offer takes its country from the request, not from a phone.
      const search = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret, ipHash: network, ipCountry: "CA" }, inventory));
      expect(search).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });

      const claimId = await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: network, ipCountry: "CA" }));
      const [trial] = await tx.select({ id: numberTrials.id, verifiedPhone: numberTrials.verifiedPhone, ipHash: numberTrials.ipHash, status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, businessId));
      expect(trial).toMatchObject({ verifiedPhone: null, ipHash: network, status: "reserved" });

      // The worker buys it, and the agent keeps no transfer number to lock.
      await as(tx, "lobbystack_worker", async (db) => {
        expect(await claimNumberProvisioning({ db }, { businessId, claimId })).toBeTruthy();
        await completeNumberProvisioning({ db }, { businessId, claimId, e164: trialNumber, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test", smsUrl: "https://example.invalid/sms" });
      });
      expect((await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.id, trial!.id)))[0]?.status).toBe("active");
      expect((await tx.select({ transferNumber: agents.transferNumber }).from(agents).where(eq(agents.businessId, businessId)))[0]?.transferNumber).toBeNull();
      expect(await as(tx, "lobbystack_worker", db => resolveNumberFallback({ db }, { businessId, e164: trialNumber }))).toEqual({ action: "reject" });

      // Out of minutes with nobody verified, calls stay unanswered and the email has no forward to name.
      expect(await as(tx, "lobbystack_worker", db => markNumberTrialMinutesExhausted({ db }, { businessId }))).toBe(true);
      expect(await as(tx, "lobbystack_worker", db => loadNumberTrialEmail({ db }, { businessId, trialId: trial!.id, email: "minutes_out" }))).toMatchObject({ trialNumber, forwardTo: null });
    });
  });

  it("asks for a mobile on a network that already started a trial, then lets the verified phone claim", async () => {
    await rollbackTest(async (tx) => {
      const network = "network-used-twice";
      const first = randomUUID();
      await tx.insert(users).values({ id: first, email: `${first}@example.invalid`, normalizedEmail: `${first}@example.invalid`, name: "First Owner", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId: firstBusiness } = await createBusiness({ db: tx as unknown as Database }, { userId: first, name: "First clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, firstBusiness));
      const firstOwner = { userId: first, businessId: firstBusiness, browserTimezone: toronto };
      const firstSearch = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...firstOwner, claimTokenSecret, ipHash: network, ipCountry: "CA" }, inventory));
      await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...firstOwner, claimToken: firstSearch.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: network }));

      const second = randomUUID();
      await tx.insert(users).values({ id: second, email: `${second}@example.invalid`, normalizedEmail: `${second}@example.invalid`, name: "Second Owner", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId: secondBusiness } = await createBusiness({ db: tx as unknown as Database }, { userId: second, name: "Second clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "verify_phone", deploymentMode: "cloud" }).where(eq(businesses.id, secondBusiness));
      const secondOwner = { userId: second, businessId: secondBusiness, browserTimezone: toronto };

      // A direct owner has no phone step, so the same network gets the plans.
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...secondOwner, finished: false, ipHash: network, ipCountry: "CA" }))).toBeNull();
      await tx.update(businesses).set({ onboardingStage: "phone_number" }).where(eq(businesses.id, secondBusiness));
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...secondOwner, claimTokenSecret, ipHash: network, ipCountry: "CA" }, inventory))).rejects.toMatchObject({ status: 429, code: "trial_ip_limited" });

      // A mobile verified before the phone step left is still the proof, and the trial records it.
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...secondOwner, phoneE164: ownerPhone, countryCode: "CA" }, verify));
      await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...secondOwner, attemptId, code: "123456" }, verify));
      const verifiedSearch = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...secondOwner, claimTokenSecret, ipHash: network, ipCountry: "CA" }, inventory));
      expect(verifiedSearch.trial).toBe(true);
      const claimId = await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...secondOwner, claimToken: verifiedSearch.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: network }));
      expect(claimId).toBeTruthy();
      expect((await tx.select({ verifiedPhone: numberTrials.verifiedPhone, ipHash: numberTrials.ipHash }).from(numberTrials).where(eq(numberTrials.businessId, secondBusiness)))[0]).toEqual({ verifiedPhone: ownerPhone, ipHash: null });
    });
  });

  it("gives one trial without a text per device in 30 days, and records the device and the time zone", async () => {
    await rollbackTest(async (tx) => {
      const device = "device-hash-1";
      const owners = [];
      for (const name of ["First device clinic", "Second device clinic"]) {
        const userId = randomUUID();
        await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
        await tx.execute(sql`set local role lobbystack_app`);
        const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "America/Toronto", businessType: "test" });
        await tx.execute(sql`reset role`);
        await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
        owners.push({ userId, businessId, browserTimezone: toronto, deviceHash: device, ipCountry: "CA" });
      }
      const [first, second] = owners as [typeof owners[number], typeof owners[number]];
      const search = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...first, claimTokenSecret, ipHash: "network-a" }, inventory));
      await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...first, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-a" }));
      expect((await tx.select({ deviceHash: numberTrials.deviceHash, browserTimezone: numberTrials.browserTimezone }).from(numberTrials).where(eq(numberTrials.businessId, first.businessId)))[0]).toEqual({ deviceHash: device, browserTimezone: toronto });

      // Another account on another network, from the same browser, gets the plans before and during the search.
      expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...second, ipHash: "network-b" }))).toMatchObject({ verificationNeeded: false, refusal: "trial_device_limited" });
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...second, claimTokenSecret, ipHash: "network-b" }, inventory))).rejects.toMatchObject({ status: 429, code: "trial_device_limited" });
      // An offer searched before the cookie came back still can't claim, since the claim checks the device under its lock.
      const early = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...second, deviceHash: null, claimTokenSecret, ipHash: "network-b" }, inventory));
      await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...second, claimToken: early.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-b" }))).rejects.toMatchObject({ status: 429, code: "trial_device_limited" });
      expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, second.businessId))).toEqual([]);
      // Another browser starts its own.
      expect(await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...second, deviceHash: "device-hash-2", claimToken: early.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-b" }))).toBeTruthy();
    });
  });

  it("still reserves a trial through the 7-argument call the previous admin makes during a release", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      const network = "network-previous-admin";
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Previous admin clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, withoutSms: true });
      const call = (key: string) => as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId, businessId, actorType: "operator" }, async (inner) => {
        // The statement the previous admin sends, word for word.
        const result = await inner.execute(sql`SELECT app.reserve_trial_number_claim(${businessId}::uuid, ${userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${key}, ${network}) AS id`);
        return String((result.rows[0] as { id?: unknown } | undefined)?.id ?? "");
      }));
      const key = randomUUID();
      const claimId = await call(key);
      expect(claimId).toMatch(/^[0-9a-f-]{36}$/);
      // The same key returns the same claim, as before.
      expect(await call(key)).toBe(claimId);
      const [claim] = await tx.select({ status: onboardingNumberClaimEvents.status, e164: onboardingNumberClaimEvents.requestedE164 }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.id, claimId));
      expect(claim).toEqual({ status: "reserved", e164: trialNumber });
      expect((await tx.select({ claimId: numberTrials.claimId, ipHash: numberTrials.ipHash, deviceHash: numberTrials.deviceHash, browserTimezone: numberTrials.browserTimezone, status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, businessId)))[0])
        .toEqual({ claimId, ipHash: network, deviceHash: null, browserTimezone: null, status: "reserved" });
      // The trial it starts counts against the network like any other.
      expect((await tx.execute(sql`SELECT count(*)::int AS marks FROM public.number_trial_marks WHERE trial_id = (SELECT id FROM public.number_trials WHERE claim_id = ${claimId}::uuid)`)).rows[0]).toEqual({ marks: 1 });
    });
  });

  describe("a trial number in the country the owner is in", () => {
    /** A direct cloud business on the number step, with a verified email and no mobile. */
    async function onNumberStep(tx: DatabaseTransaction, name: string, browserTimezone = toronto) {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: browserTimezone, businessType: "test", browserTimezone });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      return { userId, businessId, browserTimezone };
    }
    async function verifyMobile(tx: DatabaseTransaction, owner: { userId: string; businessId: string }) {
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: ownerPhone, countryCode: "CA" }, verify));
      await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify));
    }
    const search = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone?: string | undefined; deviceHash?: string | undefined }, network: { ipHash?: string; ipCountry?: string }, selection?: { countryCode: "US" | "CA"; kind: "local" }) =>
      as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret, ...network, ...(selection ? { selection } : {}) }, inventory));
    const outlook = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone?: string | undefined; deviceHash?: string | undefined }, network: { ipHash?: string; ipCountry?: string }) =>
      as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...owner, ...network })).then(({ partnerMember: _partnerMember, numberCountry: _numberCountry, ...outlook }) => outlook);

    it("locks the search to a trial country the owner is in, and refuses a trial for another country on the way without a text", async () => {
      await rollbackTest(async (tx) => {
        const canadian = await onNumberStep(tx, "Canadian clinic");
        // A Canadian asking for a US number is offered Canadian ones, and the chooser offers no other country.
        const offered = await search(tx, canadian, { ipHash: "network-ca", ipCountry: "CA" }, { countryCode: "US", kind: "local" });
        expect(offered).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });

        // Someone in a country without trial numbers gets the plans before and during the search.
        const abroad = await onNumberStep(tx, "Clinic abroad");
        expect(await outlook(tx, abroad, { ipHash: "network-bd", ipCountry: "BD" })).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
        await expect(search(tx, abroad, { ipHash: "network-bd", ipCountry: "BD" }, { countryCode: "US", kind: "local" })).rejects.toMatchObject({ status: 409, code: "trial_country_mismatch" });
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, abroad.businessId))).toEqual([]);

        // A US network from a browser in Canada, a trial country too, gets the plans as well.
        const elsewhere = await onNumberStep(tx, "Clinic elsewhere");
        expect(await outlook(tx, elsewhere, { ipHash: "network-us", ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        await expect(search(tx, elsewhere, { ipHash: "network-us", ipCountry: "US" })).rejects.toMatchObject({ status: 409, code: "trial_not_available" });
      });
    });

    it("offers numbers only in the browser's country, whatever the network says", async () => {
      await rollbackTest(async (tx) => {
        // A browser in Serbia on a US network: no number, free or paid, and the number step offers the way on without one.
        const owner = await onNumberStep(tx, "Belgrade clinic", "Europe/Belgrade");
        expect(await outlook(tx, owner, { ipHash: "network-vpn", ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: null });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_unavailable" });
        await expect(search(tx, owner, { ipHash: "network-vpn", ipCountry: "US" }, { countryCode: "US", kind: "local" })).rejects.toMatchObject({ status: 400, code: "unsupported_country" });
        // A browser in a blocked country gets no number at all, and no way on.
        const blocked = await onNumberStep(tx, "Blocked clinic", "Asia/Dhaka");
        expect(await outlook(tx, blocked, { ipHash: "network-vpn-2", ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...blocked, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_restricted" });
        await expect(search(tx, blocked, { ipHash: "network-vpn-2", ipCountry: "US" })).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        // Without a time zone, or with one that names no country, the dashboard offers no number at all.
        for (const browserTimezone of [undefined, "Etc/UTC"]) {
          const unknown = { ...owner, browserTimezone };
          expect(await outlook(tx, unknown, { ipHash: "network-vpn", ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "number_country_unknown" });
          expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...unknown, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_unknown" });
          await expect(search(tx, unknown, { ipHash: "network-vpn", ipCountry: "US" })).rejects.toMatchObject({ status: 409, code: "number_country_unknown" });
        }
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId))).toEqual([]);
      });
    });

    /** Signs up a new owner with this email, on the number step, as onNumberStep does. */
    async function ownerWithEmail(tx: DatabaseTransaction, email: string, name: string) {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email, normalizedEmail: email, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      return { userId, businessId, browserTimezone: toronto };
    }
    /** A new workspace on the number step for an account that already has one. */
    async function ownerWithEmailBusiness(tx: DatabaseTransaction, userId: string, name: string) {
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      return { businessId };
    }
    async function verifyPhone(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, phoneE164: string) {
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164, countryCode: "CA" }, verify));
      await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify));
    }
    /** Searches and claims a trial number as the dashboard does, from this network and device. */
    async function claimTrial(tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone: string }, signals: { ipHash: string; deviceHash?: string }) {
      const offered = await search(tx, owner, { ipHash: signals.ipHash, ipCountry: "CA" });
      return await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, ...signals, ipCountry: "CA", claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() }));
    }
    const claimRefusal = async (claim: Promise<unknown>) => await claim.then(() => null, (error: { code?: string }) => error.code);
    const marks = async (tx: DatabaseTransaction) => (await tx.execute<{ trial_id: string | null; user_hash: string; phone_hash: string | null; ip_hash: string | null; device_hash: string | null; failed: boolean; created_at: Date }>(sql`select trial_id, user_hash, phone_hash, ip_hash, device_hash, failed, created_at from public.number_trial_marks order by created_at`)).rows;

    it("keeps every once-per rule after the workspace that claimed the trial is deleted", async () => {
      await rollbackTest(async (tx) => {
        const email = `${randomUUID()}@example.invalid`;
        const owner = await ownerWithEmail(tx, email, "Deleted clinic");
        expect(await claimTrial(tx, owner, { ipHash: "network-deleted", deviceHash: "device-deleted" })).toBeTruthy();
        await tx.delete(businesses).where(eq(businesses.id, owner.businessId));
        // The trial's row goes with the workspace, and its mark stays, with no email, phone or id in it.
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.userId, owner.userId))).toEqual([]);
        const [mark] = await marks(tx);
        expect(mark).toMatchObject({ trial_id: null, ip_hash: "network-deleted", device_hash: "device-deleted", failed: false });
        expect(JSON.stringify(mark)).not.toContain(email);
        expect(JSON.stringify(mark)).not.toContain(owner.userId);

        // The same account starts again in a new workspace, from another network and device.
        const again = { ...owner, businessId: (await ownerWithEmailBusiness(tx, owner.userId, "Second try")).businessId };
        expect(await outlook(tx, again, { ipHash: "network-fresh", ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        expect(await claimRefusal(claimTrial(tx, again, { ipHash: "network-fresh", deviceHash: "device-fresh" }))).toBe("trial_already_used");
        // Another account on the same device, or on the same network, is refused too.
        const sameDevice = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same device");
        await expect(search(tx, { ...sameDevice, deviceHash: "device-deleted" }, { ipHash: "network-other", ipCountry: "CA" })).rejects.toMatchObject({ code: "trial_device_limited" });
        const sameNetwork = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same network");
        expect(await claimRefusal(claimTrial(tx, sameNetwork, { ipHash: "network-deleted" }))).toBe("trial_ip_limited");
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, again.businessId))).toEqual([]);
      });
    });

    it("keeps the rules after the account is deleted and signs up again, by email and by verified phone", async () => {
      await rollbackTest(async (tx) => {
        const email = `${randomUUID()}@example.invalid`;
        const phone = "+14165550177";
        const first = await ownerWithEmail(tx, email, "Account clinic");
        await verifyPhone(tx, first, phone);
        expect(await claimTrial(tx, first, { ipHash: "network-account-1" })).toBeTruthy();
        await tx.delete(businesses).where(eq(businesses.id, first.businessId));
        await tx.delete(users).where(eq(users.id, first.userId));
        expect((await marks(tx)).map((mark) => mark.trial_id)).toEqual([null]);

        // The same email signs up again, as a new account.
        const returning = await ownerWithEmail(tx, email, "Returning clinic");
        expect(await claimRefusal(claimTrial(tx, returning, { ipHash: "network-account-2" }))).toBe("trial_already_used");
        // A new email with the same verified phone gets no trial either.
        const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same phone clinic");
        await verifyPhone(tx, samePhone, phone);
        expect(await outlook(tx, samePhone, { ipHash: "network-account-3", ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        expect(await claimRefusal(claimTrial(tx, samePhone, { ipHash: "network-account-3" }))).toBe("trial_already_used");
        // A purchase that failed used up nothing, deleted or not.
        const failing = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Failed clinic");
        const failedClaim = await claimTrial(tx, failing, { ipHash: "network-failed", deviceHash: "device-failed" });
        await as(tx, "lobbystack_worker", db => failNumberProvisioning({ db }, { businessId: failing.businessId, claimId: failedClaim, unavailable: true }));
        await tx.delete(businesses).where(eq(businesses.id, failing.businessId));
        const retry = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Retry clinic");
        expect(await claimTrial(tx, retry, { ipHash: "network-failed", deviceHash: "device-failed" })).toBeTruthy();
      });
    });

    it("gives a trial with a verified mobile once per device in 30 days too", async () => {
      await rollbackTest(async (tx) => {
        const first = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Mobile clinic");
        await verifyPhone(tx, first, "+14165550178");
        expect(await claimTrial(tx, first, { ipHash: "network-mobile-1", deviceHash: "device-mobile" })).toBeTruthy();
        const second = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Second mobile clinic");
        await verifyPhone(tx, second, "+14165550179");
        expect(await outlook(tx, { ...second, deviceHash: "device-mobile" }, { ipHash: "network-mobile-2", ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_device_limited" });
        await expect(search(tx, { ...second, deviceHash: "device-mobile" }, { ipHash: "network-mobile-2", ipCountry: "CA" })).rejects.toMatchObject({ code: "trial_device_limited" });
        // An offer searched without the cookie still can't claim from that device.
        expect(await claimRefusal(claimTrial(tx, second, { ipHash: "network-mobile-2", deviceHash: "device-mobile" }))).toBe("trial_device_limited");
        expect(await claimTrial(tx, second, { ipHash: "network-mobile-2", deviceHash: "device-mobile-2" })).toBeTruthy();
      });
    });

    it("clears a mark's network and device after 31 days, and the mark after 12 months", async () => {
      await rollbackTest(async (tx) => {
        const owner = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Pruned clinic");
        expect(await claimTrial(tx, owner, { ipHash: "network-pruned", deviceHash: "device-pruned" })).toBeTruthy();
        const now = new Date();
        const day = 86_400_000;
        await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 30 * day) }));
        expect(await marks(tx)).toMatchObject([{ ip_hash: "network-pruned", device_hash: "device-pruned" }]);
        await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 32 * day) }));
        expect(await marks(tx)).toMatchObject([{ ip_hash: null, device_hash: null }]);
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 367 * day) }))).toEqual({ deleted: 1 });
        expect(await marks(tx)).toEqual([]);
        // Only the worker prunes, and no runtime role reads the marks.
        await expect(as(tx, "lobbystack_app", db => pruneNumberTrialMarks({ db }))).rejects.toThrow();
        await expect(as(tx, "lobbystack_app", async (db) => await db.execute(sql`select count(*) from public.number_trial_marks`))).rejects.toThrow();
      });
    });

    it("checks the country again at the claim, so a network switched after the search gets the plans", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Switching clinic");
        const offered = await search(tx, owner, { ipHash: "network-switch", ipCountry: "CA" });
        const claim = (ipCountry: string) => as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-switch", ipCountry }));
        await expect(claim("US")).rejects.toMatchObject({ status: 409, code: "trial_country_mismatch" });
        expect(await tx.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.businessId, owner.businessId))).toEqual([]);
        // Back in Canada, the same offer claims its trial.
        expect(await claim("CA")).toBeTruthy();
        expect((await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId)))[0]?.status).toBe("reserved");
      });
    });

    it("refuses a verified mobile's trial from another country, and keeps it where the country matches or the deployment trusts none", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Verified clinic");
        await verifyMobile(tx, owner);
        expect(await outlook(tx, owner, { ipHash: "network-us", ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
        await expect(search(tx, owner, { ipHash: "network-us", ipCountry: "US" })).rejects.toMatchObject({ status: 409, code: "trial_country_mismatch" });
        expect(await search(tx, owner, { ipHash: "network-ca", ipCountry: "CA" })).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });
        // A deployment that doesn't trust the client headers passes no country, and the mobile alone proves the trial, as before.
        expect(await outlook(tx, owner, {})).toEqual({ verificationNeeded: false, refusal: null });
        const offered = await search(tx, owner, {});
        expect(offered).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });
        expect(await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() }))).toBeTruthy();
      });
    });

    it("offers Home's free trial only where the number step would", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Home trial clinic");
        const state = (ipCountry?: string, browserTimezone = owner.browserTimezone) => as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, browserTimezone, ...(ipCountry ? { ipCountry } : {}) }));
        expect(await state("CA")).toEqual({ status: "available" });
        // A network in another country than the browser gets the plans, as the number step sends it.
        expect(await state("US")).toEqual({ status: "none" });
        // A deployment that trusts no country offers it as before.
        expect(await state()).toEqual({ status: "available" });
        for (const country of ["BD", "PK", "EG"]) expect(await state(country)).toEqual({ status: "none" });
        expect(await state("IR")).toEqual({ status: "none", refusal: "number_country_restricted" });
        // A verified mobile's trial is in its own country, so only there.
        await verifyMobile(tx, owner);
        expect(await state("CA")).toEqual({ status: "available" });
        expect(await state("US")).toEqual({ status: "none" });
        // A browser that later reports another country gets no number, and the trial is gone for good.
        expect(await state("CA", "America/New_York")).toEqual({ status: "none", refusal: "number_country_mismatch" });
        expect(await state("CA")).toEqual({ status: "none" });
      });
    });

    it("offers the plans to a business whose website is a disposable inbox service, and keeps the website", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Disposable website clinic");
        await tx.update(businesses).set({ websiteUrl: "https://tempomailusa.com/" }).where(eq(businesses.id, owner.businessId));
        expect(await outlook(tx, owner, { ipHash: "network-disposable", ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        await expect(search(tx, owner, { ipHash: "network-disposable", ipCountry: "CA" })).rejects.toMatchObject({ status: 409, code: "trial_not_available" });
        expect((await tx.select({ websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]?.websiteUrl).toBe("https://tempomailusa.com/");
        // Its own site gets the trial.
        await tx.update(businesses).set({ websiteUrl: "https://disposable-website-clinic.example/" }).where(eq(businesses.id, owner.businessId));
        expect(await outlook(tx, owner, { ipHash: "network-disposable", ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: null });
      });
    });

    it("keeps today's refusal without a text when the deployment trusts no country", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Untrusted clinic");
        expect(await outlook(tx, owner, { ipHash: "network-none" })).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        await expect(search(tx, owner, { ipHash: "network-none" })).rejects.toMatchObject({ status: 409, code: "trial_not_available" });
        await expect(search(tx, owner, { ipHash: "network-tor", ipCountry: "T1" })).rejects.toMatchObject({ status: 409, code: "trial_not_available" });
      });
    });

    it("gives no number from a sanctioned country, free or paid", async () => {
      await rollbackTest(async (tx) => {
        const trialOwner = await onNumberStep(tx, "Sanctioned trial clinic");
        expect(await outlook(tx, trialOwner, { ipHash: "network-ir", ipCountry: "IR" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        await expect(search(tx, trialOwner, { ipHash: "network-ir", ipCountry: "IR" })).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        // An offer signed elsewhere doesn't claim from there either.
        const offered = await search(tx, trialOwner, { ipHash: "network-ca-first", ipCountry: "CA" });
        await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...trialOwner, claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-ca-first", ipCountry: "IR" }))).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });

        // This owner's browser is in New York, so its numbers are US ones.
        const paidOwner = await onNumberStep(tx, "Sanctioned paid clinic", "America/New_York");
        const { businessId } = paidOwner;
        await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: "starter", subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan: "starter", subscriptionState: "active" } });
        expect(await outlook(tx, paidOwner, { ipCountry: "SY" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        await expect(search(tx, paidOwner, { ipCountry: "SY" })).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        // The same paid business searches fine from elsewhere: on a plan, the browser's country decides and the network's doesn't matter.
        const paid = await search(tx, paidOwner, { ipCountry: "FR" }, { countryCode: "CA", kind: "local" });
        expect(paid).toMatchObject({ trial: false, countryFixed: true, market: { countryCode: "US" } });
        await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...paidOwner, claimToken: paid.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "KP" }))).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        expect(await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...paidOwner, claimToken: paid.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "FR" }))).toBeTruthy();
      });
    });
  });

  it("forwards a paid business's refused calls to its transfer number, then the owner's verified phone, and rejects with neither", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", phone: ownerPhone });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Capped clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      const number = "+14165550124";
      await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: number, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}` });
      const fallback = () => as(tx, "lobbystack_worker", db => resolveNumberFallback({ db }, { businessId, e164: number }));
      const setTransfer = (transferNumber: string | null) => tx.update(agents).set({ transferNumber }).where(eq(agents.businessId, businessId));

      // An owner phone nobody verified is never a forward.
      await setTransfer(null);
      expect(await fallback()).toEqual({ action: "reject" });

      await tx.update(users).set({ phoneVerifiedAt: new Date() }).where(eq(users.id, userId));
      expect(await fallback()).toEqual({ action: "forward", to: ownerPhone });

      await setTransfer("+14165550199");
      expect(await fallback()).toEqual({ action: "forward", to: "+14165550199" });

      // A transfer number that is the dialled number itself would loop, so the owner's phone takes it.
      await setTransfer(number);
      expect(await fallback()).toEqual({ action: "forward", to: ownerPhone });

      // The worker reads the owner's phone only for the business its transaction is bound to.
      const other = await as(tx, "lobbystack_worker", db => withBusinessTransaction(db, { businessId: randomUUID(), actorType: "worker" }, async inner => (await inner.execute<{ phone: string | null }>(sql`select app.resolve_business_owner_verified_phone(${businessId}::uuid) as phone`)).rows[0]?.phone));
      expect(other).toBeNull();
    });
  });

  it("re-routes only numbers on carriers that store the refused-call forward, when that forward goes stale", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", phone: ownerPhone, phoneVerifiedAt: new Date() });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Two carrier clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      const telnyxNumber = "+14165550125";
      const [telnyx] = await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: telnyxNumber, providerPhoneId: `tx-${randomUUID()}`, carrier: "telnyx" }).returning({ id: phoneNumbers.id });
      await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: "+14165550126", providerPhoneId: `PN${randomUUID().replaceAll("-", "")}` });
      const routeJobs = async () => (await tx.select({ aggregateId: outboxMessages.aggregateId }).from(outboxMessages).where(sql`${outboxMessages.businessId} = ${businessId} and ${outboxMessages.topic} = 'phoneNumber.route'`)).map((row) => row.aggregateId);
      const refresh = () => as(tx, "lobbystack_worker", db => refreshStaleRefusedCallForwards({ db }, { businessId }));

      // A line that forwarded the call here is never the forward either.
      expect(await as(tx, "lobbystack_worker", db => resolveRefusedCallForward({ db }, { businessId, e164: telnyxNumber }))).toBe(ownerPhone);
      expect(await as(tx, "lobbystack_worker", db => resolveRefusedCallForward({ db }, { businessId, e164: telnyxNumber, forwardedFrom: ownerPhone }))).toBeNull();

      // Telnyx hasn't been told the owner's phone yet; Twilio asks the webhook on each call, so its number is left alone.
      expect(await refresh()).toBe(1);
      expect(await routeJobs()).toEqual([telnyx!.id]);

      await tx.update(phoneNumbers).set({ refusedCallsForwardTo: ownerPhone }).where(eq(phoneNumbers.id, telnyx!.id));
      expect(await refresh()).toBe(0);

      // A new owner phone makes the stored forward stale again.
      await tx.update(users).set({ phone: "+14165550112" }).where(eq(users.id, userId));
      expect(await refresh()).toBe(1);

      await tx.delete(outboxMessages).where(eq(outboxMessages.businessId, businessId));
      await enqueueRefusedCallForwardRefresh(tx, businessId);
      expect(await routeJobs()).toEqual([telnyx!.id]);
    });
  });

  it("converts a trial whose number finishes buying after the owner paid", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Paying clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "verify_phone", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto };
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: ownerPhone, countryCode: "CA" }, verify));
      await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify));
      const claimId = await as(tx, "lobbystack_app", async (db) => {
        const search = await searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory);
        return await reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipHash: "network-2" });
      });
      // The payment lands while the number is still being bought, so it finds no trial to convert.
      await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: "starter", subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan: "starter", subscriptionState: "active" } });
      const phoneNumberId = await as(tx, "lobbystack_worker", async (db) => {
        expect(await claimNumberProvisioning({ db }, { businessId, claimId })).toBeTruthy();
        return await completeNumberProvisioning({ db }, { businessId, claimId, e164: trialNumber, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test", smsUrl: "https://example.invalid/sms" });
      });
      expect((await tx.select({ status: numberTrials.status }).from(numberTrials).where(eq(numberTrials.businessId, businessId)))[0]?.status).toBe("converted");
      expect((await tx.select({ reason: phoneNumbers.reclaimReason, at: phoneNumbers.reclaimScheduledAt }).from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]).toEqual({ reason: null, at: null });
    });
  });

  it("counts a refused internet number against the rate limit, and looks a number up only within it", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee" });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "VoIP clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      const lookups: string[] = [];
      const voip = { ...verify, lookupLineType: async (phone: string) => { lookups.push(phone); return "nonFixedVoip"; } };
      const start = (phoneE164: string) => as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { userId, businessId, phoneE164, countryCode: "CA" }, voip));
      // A country without numbers gets no text, whatever the client sends.
      await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { userId, businessId, phoneE164: "+33612345678", countryCode: "FR" }, voip))).rejects.toMatchObject({ code: "phone_country_unsupported" });
      for (let index = 0; index < 5; index += 1) await expect(start(`+1416555020${index}`)).rejects.toMatchObject({ code: "phone_voip_refused" });
      // The sixth attempt this hour is refused before any paid lookup.
      await expect(start("+14165550209")).rejects.toMatchObject({ code: "verification_rate_limited" });
      expect(lookups).toHaveLength(5);
    });
  });

  it("keeps a sent code when a later number is refused, and doesn't count a lookup that errors", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee" });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Retry clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      const start = (phoneE164: string, provider: typeof verify) => as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { userId, businessId, phoneE164, countryCode: "CA" }, provider));
      const { attemptId } = await start(ownerPhone, verify);
      await expect(start("+14165550301", { ...verify, lookupLineType: async () => "nonFixedVoip" })).rejects.toMatchObject({ code: "phone_voip_refused" });
      // Without dropping the errored attempts, the second retry would hit the 30-second cooldown.
      const outage = { ...verify, lookupLineType: async () => { throw new Error("Lookup unavailable"); } };
      for (let index = 0; index < 4; index += 1) await expect(start("+14165550302", outage)).rejects.toThrow("Lookup unavailable");
      const rows = await tx.select({ id: onboardingPhoneVerifications.id, status: onboardingPhoneVerifications.status }).from(onboardingPhoneVerifications).where(eq(onboardingPhoneVerifications.userId, userId));
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === attemptId)?.status).toBe("pending");
    });
  });

  it("puts an owner in a country without numbers on the waitlist once", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Ana" });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Lisbon clinic", timezone: "Europe/Lisbon", businessType: "test" });
      await tx.execute(sql`reset role`);
      await as(tx, "lobbystack_app", async (db) => {
        await joinNumberWaitlist({ db }, { userId, businessId, countryCode: "pt" });
        await joinNumberWaitlist({ db }, { userId, businessId, countryCode: "PT" });
      });
      expect(await tx.select({ countryCode: numberWaitlist.countryCode }).from(numberWaitlist).where(eq(numberWaitlist.businessId, businessId))).toEqual([{ countryCode: "PT" }]);
    });
  });
});

/** The bell's rows for a business, oldest first. */
async function bell(tx: DatabaseTransaction, businessId: string) {
  return await tx.select({ kind: businessNotifications.kind, key: businessNotifications.dedupeKey, params: businessNotifications.params, resolved: businessNotifications.resolvedAt }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId)).orderBy(asc(businessNotifications.createdAt), asc(businessNotifications.dedupeKey));
}
const open = (rows: Awaited<ReturnType<typeof bell>>) => rows.filter((row) => !row.resolved).map((row) => row.key);

/** A direct cloud business with an active trial number that ends at `endsAt`. */
async function activeTrial(tx: DatabaseTransaction, endsAt: Date) {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
  await tx.execute(sql`set local role lobbystack_app`);
  const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Bell clinic", timezone: "America/Toronto", businessType: "test" });
  await tx.execute(sql`reset role`);
  await tx.update(businesses).set({ deploymentMode: "cloud", onboardingStage: "complete" }).where(eq(businesses.id, businessId));
  const [number] = await tx.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: trialNumber, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, status: "active", reclaimScheduledAt: new Date(endsAt.getTime() + 14 * 86_400_000), reclaimReason: "trial" }).returning({ id: phoneNumbers.id });
  const [trial] = await tx.insert(numberTrials).values({ businessId, userId, phoneNumberId: number!.id, verifiedPhone: ownerPhone, status: "active", startedAt: new Date(endsAt.getTime() - 14 * 86_400_000), endsAt }).returning({ id: numberTrials.id });
  return { userId, businessId, phoneNumberId: number!.id, trialId: trial!.id };
}

describe.skipIf(!testUrl)("the bell's trial and number notifications", () => {
  it("posts the 4-day and 1-day reminders, then the ended trial, and a paid plan clears them", async () => {
    await rollbackTest(async (tx) => {
      const endsAt = new Date("2030-01-15T05:00:00.000Z");
      const { businessId, trialId } = await activeTrial(tx, endsAt);
      const sweep = (now: Date) => as(tx, "lobbystack_worker", (db) => sweepNumberTrial({ db }, { businessId, now }));

      expect((await sweep(new Date(endsAt.getTime() - 4 * 86_400_000))).emails).toEqual(["day10"]);
      expect(await bell(tx, businessId)).toEqual([{ kind: "trial_ending", key: `trial_ending:${trialId}:4`, params: { days: 4 }, resolved: null }]);
      // Running again the same hour posts nothing new.
      expect((await sweep(new Date(endsAt.getTime() - 4 * 86_400_000 + 3_600_000))).emails).toEqual([]);

      expect((await sweep(new Date(endsAt.getTime() - 86_400_000))).emails).toEqual(["day13"]);
      let rows = await bell(tx, businessId);
      expect(open(rows)).toEqual([`trial_ending:${trialId}:1`]);
      expect(rows.find((row) => row.key === `trial_ending:${trialId}:1`)?.params).toEqual({ days: 1 });

      expect(await sweep(new Date(endsAt.getTime() + 26 * 3_600_000))).toEqual({ ended: true, emails: ["ended"] });
      rows = await bell(tx, businessId);
      expect(open(rows)).toEqual([`trial_ended:${trialId}`]);
      expect(rows.filter((row) => row.kind === "trial_ending").every((row) => row.resolved)).toBe(true);

      await as(tx, "lobbystack_worker", (db) => withBusinessTransaction(db, { businessId, actorType: "worker" }, (inner) => keepBusinessNumbersInTransaction(inner, { businessId })));
      expect(open(await bell(tx, businessId))).toEqual([]);
    });
  });

  it("posts used-up trial minutes once, and converting the trial clears it", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, trialId } = await activeTrial(tx, new Date(Date.now() + 5 * 86_400_000));
      expect(await as(tx, "lobbystack_worker", (db) => markNumberTrialMinutesExhausted({ db }, { businessId }))).toBe(true);
      expect(await as(tx, "lobbystack_worker", (db) => markNumberTrialMinutesExhausted({ db }, { businessId }))).toBe(false);
      expect(open(await bell(tx, businessId))).toEqual([`trial_minutes_used_up:${trialId}`]);
      await as(tx, "lobbystack_worker", (db) => withBusinessTransaction(db, { businessId, actorType: "worker" }, (inner) => convertNumberTrialInTransaction(inner, { businessId })));
      expect(open(await bell(tx, businessId))).toEqual([]);
    });
  });

  it("warns before releasing a number whose plan ended, and a paid plan clears the warning", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, phoneNumberId } = await activeTrial(tx, new Date(Date.now() + 5 * 86_400_000));
      const releaseAt = new Date("2030-02-01T12:00:00.000Z");
      await tx.update(numberTrials).set({ status: "converted" }).where(eq(numberTrials.businessId, businessId));
      await tx.update(phoneNumbers).set({ reclaimScheduledAt: releaseAt, reclaimReason: "subscription_ended" }).where(eq(phoneNumbers.id, phoneNumberId));
      const sweep = () => as(tx, "lobbystack_worker", (db) => sweepNumberReleases({ db }, { businessId, now: new Date(releaseAt.getTime() - 2 * 86_400_000) }));
      expect(await sweep()).toBe(1);
      expect(await sweep()).toBe(1);
      expect(await bell(tx, businessId)).toEqual([{ kind: "number_release_soon", key: `number_release_soon:${phoneNumberId}:2030-02-01`, params: { number: trialNumber, releaseAt: releaseAt.toISOString() }, resolved: null }]);
      await as(tx, "lobbystack_worker", (db) => withBusinessTransaction(db, { businessId, actorType: "worker" }, (inner) => keepBusinessNumbersInTransaction(inner, { businessId })));
      expect(open(await bell(tx, businessId))).toEqual([]);
    });
  });

  it("posts a released number in place of the trial's items, a failed purchase, and clears both once a number is bought", async () => {
    await rollbackTest(async (tx) => {
      const { userId, businessId, phoneNumberId, trialId } = await activeTrial(tx, new Date(Date.now() - 86_400_000));
      await as(tx, "lobbystack_worker", (db) => sweepNumberTrial({ db }, { businessId }));
      expect(open(await bell(tx, businessId))).toEqual([`trial_ended:${trialId}`]);

      await as(tx, "lobbystack_worker", (db) => withBusinessTransaction(db, { businessId, actorType: "worker" }, (inner) => postNumberReleasedInTransaction(inner, { businessId, phoneNumberId, e164: trialNumber, trial: true })));
      let rows = await bell(tx, businessId);
      expect(open(rows)).toEqual([`number_released:${phoneNumberId}`]);
      expect(rows.find((row) => row.kind === "number_released")?.params).toEqual({ number: trialNumber, trial: true });

      const claim = async (requestedE164: string) => (await tx.insert(onboardingNumberClaimEvents).values({ businessId, userId, requestedE164, selectionContext: {}, claimTokenHash: randomUUID(), idempotencyKey: randomUUID(), status: "provisioning" }).returning({ id: onboardingNumberClaimEvents.id }))[0]!.id;
      const failed = await claim("+14165550177");
      await as(tx, "lobbystack_worker", (db) => failNumberProvisioning({ db }, { businessId, claimId: failed, unavailable: true }));
      rows = await bell(tx, businessId);
      expect(rows.find((row) => row.kind === "number_purchase_failed")).toEqual({ kind: "number_purchase_failed", key: `number_purchase_failed:${failed}`, params: { number: "+14165550177", unavailable: true }, resolved: null });

      const bought = await claim("+14165550188");
      await as(tx, "lobbystack_worker", (db) => completeNumberProvisioning({ db }, { businessId, claimId: bought, e164: "+14165550188", providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test" }));
      expect(open(await bell(tx, businessId))).toEqual([]);
    });
  });

  describe("the country numbers come from, decided once", () => {
    /** A new account that signs up and creates its workspace from a browser in `browserTimezone`, on `deviceHash`. */
    async function signUp(tx: DatabaseTransaction, browserTimezone: string, deviceHash: string) {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Sighted clinic", timezone: browserTimezone, businessType: "test", browserTimezone, deviceHash });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      return { userId, businessId, deviceHash };
    }
    const network = (owner: { businessId: string }) => ({ ipHash: `network-${owner.businessId}`, ipCountry: "US" });
    const usInventory = { listAvailablePhoneNumbers: async () => [{ phoneE164: "+12125550188", countryCode: "US", capabilities: { sms: false, voice: true } }] };
    const outlookFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string) =>
      as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...owner, ...network(owner), browserTimezone })).then(({ verificationNeeded, refusal }) => ({ verificationNeeded, refusal }));
    const searchFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string) =>
      as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, ...network(owner), browserTimezone, claimTokenSecret }, usInventory));
    /** A trial offer for a US number, signed as the dashboard signs one, which a refused search would never have made. */
    async function usTrialOffer(owner: { userId: string; businessId: string }) {
      const [offer] = await offerBusinessNumbers({ userId: owner.userId, businessId: owner.businessId, purpose: "onboarding", eligibility: { market: { countryCode: "US", source: "selection" }, trial: { verifiedPhone: null }, countryFixed: true, smsRequired: false, countryLocked: true }, claimTokenSecret, via: "dashboard" }, usInventory);
      return offer!.claimToken;
    }
    const claimFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string, claimToken: string) =>
      as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, ...network(owner), browserTimezone, claimToken, claimTokenSecret, idempotencyKey: randomUUID() })).then(() => "claimed", (error: { code?: string }) => error.code);

    it("refuses an account that first reported a blocked country, then switches its time zone to the US", async () => {
      await rollbackTest(async (tx) => {
        const mismatchEvents = async (businessId: string) => (await tx.select({ properties: productEvents.properties }).from(productEvents).where(sql`${productEvents.businessId} = ${businessId} and ${productEvents.name} = 'billing.number_country_mismatch'`)).map((row) => row.properties);
        const owner = await signUp(tx, "Asia/Dhaka", "device-replay-a");
        expect(await outlookFrom(tx, owner, "Asia/Dhaka")).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        // The same account, now on Los Angeles time behind a US network.
        expect(await outlookFrom(tx, owner, "America/Los_Angeles")).toEqual({ verificationNeeded: false, refusal: "number_country_mismatch" });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, ipCountry: "US", browserTimezone: "America/Los_Angeles" }))).toEqual({ status: "none", refusal: "number_country_mismatch" });
        await expect(searchFrom(tx, owner, "America/Los_Angeles")).rejects.toMatchObject({ status: 409, code: "number_country_mismatch" });
        expect(await claimFrom(tx, owner, "America/Los_Angeles", await usTrialOffer(owner))).toBe("number_country_mismatch");
        // Each refused search or claim is reported, with both countries.
        expect(await mismatchEvents(owner.businessId)).toEqual([
          expect.objectContaining({ operation: "search", firstCountry: "BD", requestCountry: "US" }),
          expect.objectContaining({ operation: "claim", firstCountry: "BD", requestCountry: "US" }),
        ]);
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId))).toEqual([]);
      });
    });

    it("refuses a trial to a new account on a device two accounts used from a blocked country", async () => {
      await rollbackTest(async (tx) => {
        const device = "device-replay-shared";
        for (const _account of ["A", "B"]) {
          const blocked = await signUp(tx, "Asia/Dhaka", device);
          expect(await outlookFrom(tx, blocked, "Asia/Dhaka")).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        }
        // A new account on the same device, whose own browser only ever reported Phoenix.
        const fresh = await signUp(tx, "America/Phoenix", device);
        expect(await outlookFrom(tx, fresh, "America/Phoenix")).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...fresh, ipCountry: "US", browserTimezone: "America/Phoenix" }))).toEqual({ status: "none" });
        await expect(searchFrom(tx, fresh, "America/Phoenix")).rejects.toMatchObject({ status: 409, code: "trial_not_available" });
        expect(await claimFrom(tx, fresh, "America/Phoenix", await usTrialOffer(fresh))).toBe("trial_not_available");
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, fresh.businessId))).toEqual([]);
      });
    });

    it("gives an account that signs up in the US a trial number there", async () => {
      await rollbackTest(async (tx) => {
        const owner = await signUp(tx, "America/Chicago", "device-us");
        expect(await outlookFrom(tx, owner, "America/Chicago")).toEqual({ verificationNeeded: false, refusal: null });
        expect(await searchFrom(tx, owner, "America/Chicago")).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "US" } });
        const offered = await searchFrom(tx, owner, "America/New_York");
        expect(await claimFrom(tx, owner, "America/Denver", offered.numbers[0]!.claimToken)).toBe("claimed");
        expect((await tx.select({ number: users.numberCountry }).from(users).where(eq(users.id, owner.userId)))[0]).toEqual({ number: "US" });
      });
    });

    it("decides an account from before sightings by its oldest workspace's time zone", async () => {
      await rollbackTest(async (tx) => {
        const owner = await signUp(tx, "America/Toronto", "device-backfill");
        // As the account and workspace were before migration 0236.
        await tx.update(users).set({ numberCountry: null, numberCountrySightedAt: null }).where(eq(users.id, owner.userId));
        await tx.update(businesses).set({ numberCountry: null, numberCountrySightedAt: null }).where(eq(businesses.id, owner.businessId));
        await tx.execute(sql`delete from public.number_country_sightings where user_id = ${owner.userId}::uuid or business_id = ${owner.businessId}::uuid or device_hash = ${owner.deviceHash}`);
        await expect(searchFrom(tx, owner, "America/New_York")).rejects.toMatchObject({ code: "number_country_mismatch" });
        expect((await tx.select({ number: users.numberCountry }).from(users).where(eq(users.id, owner.userId)))[0]).toEqual({ number: "CA" });
        expect((await tx.select({ number: businesses.numberCountry }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]).toEqual({ number: "CA" });
      });
    });

    it("gives a team member who works from another country the workspace's numbers, and no trial", async () => {
      await rollbackTest(async (tx) => {
        const owner = await signUp(tx, "America/Toronto", "device-employer");
        // An admin invited to the Canadian workspace, whose own browser is in the US, and who owns no workspace.
        const memberId = randomUUID();
        await tx.insert(users).values({ id: memberId, email: `${memberId}@example.invalid`, normalizedEmail: `${memberId}@example.invalid`, name: "Alex Kim", emailVerified: true });
        await tx.insert(businessMemberships).values({ businessId: owner.businessId, userId: memberId, role: "business_admin", status: "active" });
        const member = { userId: memberId, businessId: owner.businessId, deviceHash: "device-member" };
        const outlook = await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...member, ...network(member), browserTimezone: "America/Chicago" }));
        // The workspace's numbers are Canadian, and the member's US sighting counts against its trial.
        expect(outlook).toEqual({ partnerMember: false, numberCountry: "CA", verificationNeeded: false, refusal: "trial_not_available" });
        expect(await outlookFrom(tx, owner, "America/Toronto")).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        await tx.insert(billingAccounts).values({ businessId: owner.businessId, billingKey: `business:${owner.businessId}`, plan: "starter", subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan: "starter", subscriptionState: "active" } });
        const canadian = { listAvailablePhoneNumbers: async () => [{ phoneE164: "+14165550177", countryCode: "CA", capabilities: { sms: true, voice: true } }] };
        const found = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...member, ...network(member), browserTimezone: "America/Chicago", claimTokenSecret }, canadian));
        expect(found).toMatchObject({ trial: false, countryFixed: true, market: { countryCode: "CA" } });
        expect(await claimFrom(tx, member, "America/Chicago", found.numbers[0]!.claimToken)).toBe("claimed");
        // The member's own first country is the US, not the employer's, and their time zone can't move from it.
        expect((await tx.select({ number: users.numberCountry }).from(users).where(eq(users.id, memberId)))[0]).toEqual({ number: "US" });
        await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...member, ...network(member), browserTimezone: "Europe/Belgrade", claimTokenSecret }, canadian))).rejects.toMatchObject({ code: "number_country_mismatch" });
      });
    });

    it("leaves a self-hosted server's numbers to it in any time zone, and still refuses a sanctioned network", async () => {
      await rollbackTest(async (tx) => {
        const owner = await signUp(tx, "Asia/Kolkata", "device-self-hosted");
        await tx.update(businesses).set({ deploymentMode: "self_hosted_standard" }).where(eq(businesses.id, owner.businessId));
        const india = { ...owner, ipHash: "network-self-hosted", ipCountry: "IN", browserTimezone: "Asia/Kolkata" };
        const usInventory = { listAvailablePhoneNumbers: async () => [{ phoneE164: "+12125550188", countryCode: "US", capabilities: { sms: true, voice: true } }] };
        expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, india)).then(({ verificationNeeded, refusal }) => ({ verificationNeeded, refusal }))).toEqual({ verificationNeeded: false, refusal: null });
        const found = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...india, selection: { countryCode: "US", kind: "local" }, claimTokenSecret }, usInventory));
        expect(found).toMatchObject({ market: { countryCode: "US" }, numbers: [expect.objectContaining({ phoneE164: "+12125550188" })] });
        await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...india, ipCountry: "IR", selection: { countryCode: "US", kind: "local" }, claimTokenSecret }, usInventory))).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        await expect(as(tx, "lobbystack_app", db => skipOnboardingNumber({ db }, { ...india, ipCountry: "IR" }))).rejects.toMatchObject({ status: 403, code: "number_country_restricted" });
        await as(tx, "lobbystack_app", db => skipOnboardingNumber({ db }, india));
        expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]).toEqual({ stage: "attribution" });
      });
    });
  });
});
