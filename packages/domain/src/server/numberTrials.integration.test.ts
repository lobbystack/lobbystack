import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, billingAccounts, businessMemberships, businesses, businessNotifications, createDatabaseClient, numberTrials, numberWaitlist, onboardingNumberClaimEvents, onboardingPhoneVerifications, outboxMessages, phoneNumbers, productEvents, users, withBusinessTransaction, type Database, type DatabaseTransaction, defaultAgentIdOf } from "@lobbystack/db";

import { numberTrialUsedInTransaction, pruneNumberTrialMarks, convertNumberTrialInTransaction, enqueueRefusedCallForwardRefresh, getNumberTrialState, onboardingNumberTrialOutlook, postNumberReleasedInTransaction, sweepNumberReleases, isNumberTrialEnded, joinNumberWaitlist, keepBusinessNumbersInTransaction, loadNumberTrialEmail, markNumberTrialMinutesExhausted, numberStepRedirect, refreshStaleRefusedCallForwards, resolveNumberFallback, resolveRefusedCallForward, sweepNumberTrial } from "./numberTrials";
import { claimNumberProvisioning, completeNumberProvisioning, failNumberProvisioning, offerBusinessNumbers, reserveOnboardingNumberClaim, searchBusinessNumberInventory, skipOnboardingNumber } from "./phoneNumbers";
import { checkOnboardingPhoneVerificationCode, startOnboardingPhoneVerification } from "./phoneVerification";
import { numberTrialMarkKey } from "./numberTrialMarks";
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
// A test-only NUMBER_TRIAL_MARK_SECRET.
const markSecret = "test-only-number-trial-mark-secret-0123456789";

/** Runs with NUMBER_TRIAL_MARK_SECRET set to the test secret, or unset, then restores it. */
async function withMarkSecret<T>(run: () => Promise<T>, value: string | null = markSecret): Promise<T> {
  const previous = process.env.NUMBER_TRIAL_MARK_SECRET;
  if (value === null) delete process.env.NUMBER_TRIAL_MARK_SECRET;
  else process.env.NUMBER_TRIAL_MARK_SECRET = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.NUMBER_TRIAL_MARK_SECRET;
    else process.env.NUMBER_TRIAL_MARK_SECRET = previous;
  }
}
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

describe.skipIf(!testUrl)("default paid-only host behavior", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    delete process.env.HOST_FREE_NUMBER_TRIALS_ENABLED;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses free trial numbers by default when HOST_FREE_NUMBER_TRIALS_ENABLED is unset", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Paid-only clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto, ipCountry: "CA" };

      expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, owner))).toMatchObject({
        verificationNeeded: false,
        refusal: "dedicated_number_requires_paid_plan",
      });
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toEqual({ status: "none" });
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory))).rejects.toMatchObject({
        status: 409,
        code: "number_trial_unavailable",
        reason: "trial_not_available",
      });
    });
  });
});

describe.skipIf(!testUrl)("free trial numbers against dedicated PostgreSQL roles", () => {
  beforeEach(() => {
    vi.stubEnv("HOST_FREE_NUMBER_TRIALS_ENABLED", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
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

      // The number step asks for the mobile itself, so it sends nobody to the phone step.
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false }))).toBeNull();
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toEqual({ status: "available", phoneVerified: false });

      // The owner verifies a mobile by text, and the trial claims with it.
      const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: ownerPhone, countryCode: "CA" }, verify));
      expect(await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify))).toMatchObject({ approved: true });
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, businessId)))[0]?.stage).toBe("phone_number");
      expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, owner))).toEqual({ status: "available", phoneVerified: true });
      expect(await as(tx, "lobbystack_app", db => numberStepRedirect({ db }, { ...owner, finished: false }))).toBeNull();

      // The number they pick is a trial, and the worker buys it.
      const claimId = await as(tx, "lobbystack_app", async (db) => {
        const search = await searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory);
        expect(search.trial).toBe(true);
        return await reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() });
      });
      const phoneNumberId = await as(tx, "lobbystack_worker", async (db) => {
        expect(await claimNumberProvisioning({ db }, { businessId, claimId })).toBeTruthy();
        return await completeNumberProvisioning({ db }, { businessId, claimId, e164: trialNumber, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, voiceUrl: "sip-trunk:TK-test", smsUrl: "https://example.invalid/sms" });
      });
      const [trial] = await tx.select({ id: numberTrials.id, status: numberTrials.status, endsAt: numberTrials.endsAt }).from(numberTrials).where(eq(numberTrials.businessId, businessId));
      expect(trial?.status).toBe("active");
      // With paid-first onboarding, buying a number finishes onboarding.
      expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, businessId)))[0]?.stage).toBe("complete");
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

  it("refuses a trial without a verified mobile at the search and the claim, from a clean network too", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "No-text clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto, ipCountry: "CA" };

      // The number step asks for the mobile before any search.
      expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, owner))).toMatchObject({ verificationNeeded: true, refusal: null });
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory))).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });

      // An offer that expects no text, as the dashboard signed before every trial needed one, can't claim either.
      const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, withoutSms: true });
      const reserve = as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId, businessId, actorType: "operator" }, async (inner) => {
        await inner.execute(sql`SELECT app.reserve_trial_number_claim(${businessId}::uuid, ${userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${"network-clean"}::text, ${null}::text, ${toronto}::text)`);
      }));
      await expect(reserve).rejects.toThrow();
      expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    });
  });

  it("refuses an internet phone and a landline at the phone step, and a phone verified only for alerts at the claim", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "VoIP clinic", timezone: "America/Toronto", businessType: "test" });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto, ipCountry: "CA" };
      const start = (lineType: string | null, phoneE164: string) => as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164, countryCode: "CA" }, { ...verify, lookupLineType: async () => lineType }));
      // Five refusals, the phone step's hourly limit per person; lineTypeRefusal's unit test covers every line type.
      // Each shows the same refusal and keeps its reason for the log.
      for (const [index, [lineType, reason]] of ([["nonFixedVoip", "phone_voip_refused"], ["fixedVoip", "phone_voip_refused"], ["landline", "phone_not_mobile"], ["unknown", "phone_not_mobile"], [null, "phone_not_mobile"]] as const).entries()) {
        await expect(start(lineType, `+141655502${index}0`), String(lineType)).rejects.toMatchObject({ status: 422, code: "phone_not_accepted", reason });
      }
      expect((await tx.select({ lastError: onboardingPhoneVerifications.lastError }).from(onboardingPhoneVerifications).where(eq(onboardingPhoneVerifications.status, "failed"))).map((row) => row.lastError).sort()).toEqual(["phone_not_mobile", "phone_not_mobile", "phone_not_mobile", "phone_voip_refused", "phone_voip_refused"]);
      expect(await tx.select({ id: onboardingPhoneVerifications.id }).from(onboardingPhoneVerifications).where(eq(onboardingPhoneVerifications.status, "approved"))).toEqual([]);

      // A phone verified with no lookup, as SMS alerts verify one, doesn't back a trial.
      await tx.update(users).set({ phone: ownerPhone, phoneVerifiedAt: new Date() }).where(eq(users.id, userId));
      await tx.insert(onboardingPhoneVerifications).values({ businessId, userId, phoneE164: ownerPhone, countryCode: "CA", lineType: null, status: "approved", approvedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), requestFingerprint: "alerts" });
      expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, owner))).toMatchObject({ verificationNeeded: true, refusal: null });
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory))).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });
      // Nor does an offer signed for it, since the claim function reads the lookup too.
      const [offer] = await offerBusinessNumbers({ userId, businessId, purpose: "onboarding", eligibility: { market: { countryCode: "CA", source: "selection" }, trial: { verifiedPhone: ownerPhone }, countryFixed: true, smsRequired: false, countryLocked: true }, claimTokenSecret, via: "dashboard" }, inventory);
      await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: offer!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() }))).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });
      const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, verifiedPhone: ownerPhone });
      await expect(as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId, businessId, actorType: "operator" }, async (inner) => {
        await inner.execute(sql`SELECT app.reserve_trial_number_claim(${businessId}::uuid, ${userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${null}::text, ${null}::text, ${toronto}::text)`);
      }))).rejects.toThrow();
    });
  });

  it("refuses a mobile from another country than the workspace's numbers at the phone step and at the claim", async () => {
    await rollbackTest(async (tx) => {
      const userId = randomUUID();
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
      await tx.execute(sql`set local role lobbystack_app`);
      const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name: "Border clinic", timezone: "America/Toronto", businessType: "test", browserTimezone: toronto });
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
      const owner = { userId, businessId, browserTimezone: toronto };
      // The workspace's numbers are Canadian, so a US mobile gets no text.
      expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, owner))).toMatchObject({ verificationNeeded: true, numberCountry: "CA" });
      await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: "+12125550111", countryCode: "US" }, verify))).rejects.toMatchObject({ status: 422, reason: "phone_country_mismatch" });
      // Nor does a mobile from a country without trial numbers.
      await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: "+447400123456", countryCode: "GB" }, verify))).rejects.toMatchObject({ status: 422 });
      // A US mobile verified some other way still can't claim a Canadian trial number: the claim function checks the country.
      await tx.update(users).set({ phone: "+12125550111", phoneVerifiedAt: new Date() }).where(eq(users.id, userId));
      await tx.insert(onboardingPhoneVerifications).values({ businessId, userId, phoneE164: "+12125550111", countryCode: "US", lineType: "mobile", status: "approved", approvedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), requestFingerprint: "elsewhere" });
      await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory))).rejects.toMatchObject({ status: 409, reason: "trial_country_mismatch" });
      const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, verifiedPhone: "+12125550111" });
      await expect(as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId, businessId, actorType: "operator" }, async (inner) => {
        await inner.execute(sql`SELECT app.reserve_trial_number_claim(${businessId}::uuid, ${userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${null}::text, ${null}::text, ${toronto}::text)`);
      }))).rejects.toThrow();
      expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    });
  });

  it("asks no mobile of a paid plan or a self-hosted install, which have no free trial", async () => {
    await rollbackTest(async (tx) => {
      for (const [name, deploymentMode, plan] of [["Paid clinic", "cloud", "starter"], ["Self-hosted clinic", "self_hosted_standard", null]] as const) {
        const userId = randomUUID();
        await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
        await tx.execute(sql`set local role lobbystack_app`);
        const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "America/Toronto", businessType: "test" });
        await tx.execute(sql`reset role`);
        await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode }).where(eq(businesses.id, businessId));
        if (plan) await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan, subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan, subscriptionState: "active" } });
        const owner = { userId, businessId, browserTimezone: toronto, ipCountry: "CA" };
        expect(await as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, owner)), name).toMatchObject({ verificationNeeded: false, refusal: null });
        // A self-hosted install texts from its own number, so it searches numbers that take texts.
        const search = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, { listAvailablePhoneNumbers: async () => [{ phoneE164: trialNumber, countryCode: "CA", capabilities: { sms: true, voice: true } }] }));
        expect(search.trial, name).toBe(false);
        expect(await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() })), name).toBeTruthy();
        // The phone step, which alerts and transfers still use there, keeps its looser line rule: a line the carrier can't place gets its code.
        await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: `+1416555${deploymentMode === "cloud" ? "0141" : "0142"}`, countryCode: "CA" }, { ...verify, lookupLineType: async () => "unknown" })), name).resolves.toMatchObject({ attemptId: expect.any(String) });
      }
    });
  });

  it("doesn't hold a network that started a trial against a verified mobile, and records no network", async () => {
    await rollbackTest(async (tx) => {
      const owners = [];
      for (const [name, phoneE164] of [["First clinic", "+14165550161"], ["Second clinic", "+14165550162"]] as const) {
        const userId = randomUUID();
        await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Lee", emailVerified: true });
        await tx.execute(sql`set local role lobbystack_app`);
        const { businessId } = await createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "America/Toronto", businessType: "test" });
        await tx.execute(sql`reset role`);
        await tx.update(businesses).set({ onboardingStage: "phone_number", deploymentMode: "cloud" }).where(eq(businesses.id, businessId));
        const owner = { userId, businessId, browserTimezone: toronto, ipCountry: "CA" };
        const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164, countryCode: "CA" }, verify));
        await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify));
        owners.push({ ...owner, phoneE164 });
      }
      for (const owner of owners) {
        const search = await as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret }, inventory));
        expect(await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() }))).toBeTruthy();
        expect((await tx.select({ verifiedPhone: numberTrials.verifiedPhone, ipHash: numberTrials.ipHash, browserTimezone: numberTrials.browserTimezone }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId)))[0]).toEqual({ verifiedPhone: owner.phoneE164, ipHash: null, browserTimezone: toronto });
      }
    });
  });

  it("has no 7-argument claim left, and hashes a value of only spaces as no value", async () => {
    await rollbackTest(async (tx) => {
      expect((await tx.execute(sql`SELECT to_regprocedure('app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text)') AS fn`)).rows[0]).toEqual({ fn: null });
      expect((await tx.execute(sql`SELECT to_regprocedure('app.reserve_trial_number_claim(uuid, uuid, text, jsonb, text, text, text, text, text)') IS NOT NULL AS fn`)).rows[0]).toEqual({ fn: true });
      expect((await tx.execute(sql`SELECT app.number_trial_mark_hash('phone', '   ') AS spaces, app.number_trial_mark_hash('phone', '') AS empty, app.number_trial_mark_hash('phone', ' +14165550100 ') = app.number_trial_mark_hash('phone', '+14165550100') AS trimmed`)).rows[0]).toEqual({ spaces: null, empty: null, trimmed: true });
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
    const search = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone?: string | undefined; deviceHash?: string | undefined }, network: { ipCountry?: string }, selection?: { countryCode: "US" | "CA"; kind: "local" }) =>
      as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, claimTokenSecret, ...network, ...(selection ? { selection } : {}) }, inventory));
    const outlook = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone?: string | undefined; deviceHash?: string | undefined }, network: { ipCountry?: string }) =>
      as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...owner, ...network })).then(({ partnerMember: _partnerMember, numberCountry: _numberCountry, ...outlook }) => outlook);

    it("locks the search to the verified mobile's trial country, and refuses a trial for another country", async () => {
      await rollbackTest(async (tx) => {
        const canadian = await onNumberStep(tx, "Canadian clinic");
        // A Canadian asking for a US number is offered Canadian ones, and the chooser offers no other country.
        await verifyMobile(tx, canadian);
        const offered = await search(tx, canadian, { ipCountry: "CA" }, { countryCode: "US", kind: "local" });
        expect(offered).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });

        // Someone in a country without trial numbers gets the plans before the phone step and at the search.
        const abroad = await onNumberStep(tx, "Clinic abroad");
        expect(await outlook(tx, abroad, { ipCountry: "BD" })).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
        await expect(search(tx, abroad, { ipCountry: "BD" }, { countryCode: "US", kind: "local" })).rejects.toMatchObject({ status: 409, reason: "trial_country_mismatch" });
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, abroad.businessId))).toEqual([]);

        // A US network from a browser in Canada verifies first, and its Canadian mobile then has to be where the network is.
        const elsewhere = await onNumberStep(tx, "Clinic elsewhere");
        expect(await outlook(tx, elsewhere, { ipCountry: "US" })).toEqual({ verificationNeeded: true, refusal: null });
        await expect(search(tx, elsewhere, { ipCountry: "US" })).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });
        await verifyPhone(tx, elsewhere, "+14165550163");
        expect(await outlook(tx, elsewhere, { ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
        await expect(search(tx, elsewhere, { ipCountry: "US" })).rejects.toMatchObject({ status: 409, reason: "trial_country_mismatch" });
      });
    });

    it("offers numbers only in the browser's country, whatever the network says", async () => {
      await rollbackTest(async (tx) => {
        // A browser in Serbia on a US network: no number, free or paid, and the number step offers the way on without one.
        const owner = await onNumberStep(tx, "Belgrade clinic", "Europe/Belgrade");
        expect(await outlook(tx, owner, { ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: null });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_unavailable" });
        await expect(search(tx, owner, { ipCountry: "US" }, { countryCode: "US", kind: "local" })).rejects.toMatchObject({ status: 400, code: "unsupported_country" });
        // A browser in a blocked country gets no number at all, and no way on.
        const blocked = await onNumberStep(tx, "Blocked clinic", "Asia/Dhaka");
        expect(await outlook(tx, blocked, { ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...blocked, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_restricted" });
        await expect(search(tx, blocked, { ipCountry: "US" })).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
        // Without a time zone, or with one that names no country, the dashboard offers no number at all.
        for (const browserTimezone of [undefined, "Etc/UTC"]) {
          const unknown = { ...owner, browserTimezone };
          expect(await outlook(tx, unknown, { ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "number_country_unknown" });
          expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...unknown, ipCountry: "US" }))).toEqual({ status: "none", refusal: "number_country_unknown" });
          await expect(search(tx, unknown, { ipCountry: "US" })).rejects.toMatchObject({ status: 403, reason: "number_country_unknown" });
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
    /** Searches and claims a trial number as the dashboard does, from this device, with the owner's verified mobile. */
    async function claimTrial(tx: DatabaseTransaction, owner: { userId: string; businessId: string; browserTimezone: string }, signals: { deviceHash?: string } = {}) {
      const offered = await search(tx, { ...owner, ...signals }, { ipCountry: "CA" });
      return await as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, ...signals, ipCountry: "CA", claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() }));
    }
    const claimRefusal = async (claim: Promise<unknown>) => await claim.then(() => null, (error: { reason?: string; code?: string }) => error.reason ?? error.code);
    // These tests read the whole marks table, so they start from an empty one: a seed or a replacement check run on the same database leaves marks of its own.
    const clearOtherMarks = async (tx: DatabaseTransaction) => { await tx.execute(sql`delete from public.number_trial_marks`); };
    const marks = async (tx: DatabaseTransaction) => (await tx.execute<{ trial_id: string | null; user_hash: string | null; phone_hash: string | null; ip_hash: string | null; device_hash: string | null; failed: boolean; created_at: Date }>(sql`select trial_id, user_hash, phone_hash, ip_hash, device_hash, failed, created_at from public.number_trial_marks order by created_at`)).rows;

    it("keeps every once-per rule after the workspace that claimed the trial is deleted", async () => {
      await rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const email = `${randomUUID()}@example.invalid`;
        const phone = "+14165550171";
        const owner = await ownerWithEmail(tx, email, "Deleted clinic");
        await verifyPhone(tx, owner, phone);
        expect(await claimTrial(tx, owner, { deviceHash: "device-deleted" })).toBeTruthy();
        await tx.delete(businesses).where(eq(businesses.id, owner.businessId));
        // The trial's row goes with the workspace, and its mark stays, with no email, phone or id in it.
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.userId, owner.userId))).toEqual([]);
        const [mark] = await marks(tx);
        expect(mark).toMatchObject({ trial_id: null, ip_hash: null, device_hash: "device-deleted", phone_hash: expect.any(String), failed: false });
        expect(JSON.stringify(mark)).not.toContain(email);
        expect(JSON.stringify(mark)).not.toContain(owner.userId);
        expect(JSON.stringify(mark)).not.toContain(phone);

        // The same account starts again in a new workspace, from another device.
        const again = { ...owner, businessId: (await ownerWithEmailBusiness(tx, owner.userId, "Second try")).businessId };
        expect(await outlook(tx, again, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        // Its mobile backed that trial, so the phone step won't text it again.
        await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...again, phoneE164: phone, countryCode: "CA" }, verify))).rejects.toMatchObject({ status: 422, reason: "trial_phone_used" });
        await verifyPhone(tx, again, "+14165550172");
        expect(await claimRefusal(claimTrial(tx, again, { deviceHash: "device-fresh" }))).toBe("trial_already_used");
        // Another account on the same device is refused before the phone step, and at the search after it.
        const sameDevice = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same device");
        expect(await outlook(tx, { ...sameDevice, deviceHash: "device-deleted" }, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_device_limited" });
        await verifyPhone(tx, sameDevice, "+14165550173");
        await expect(search(tx, { ...sameDevice, deviceHash: "device-deleted" }, { ipCountry: "CA" })).rejects.toMatchObject({ reason: "trial_device_limited" });
        // Another account with that mobile gets no text for it.
        const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same phone");
        await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...samePhone, phoneE164: phone, countryCode: "CA" }, verify))).rejects.toMatchObject({ status: 422, reason: "trial_phone_used" });
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, again.businessId))).toEqual([]);
      });
    });

    it("keeps the rules after the account is deleted and signs up again, by email and by verified phone", async () => {
      await rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const email = `${randomUUID()}@example.invalid`;
        const phone = "+14165550177";
        const first = await ownerWithEmail(tx, email, "Account clinic");
        // Another account verifies the same mobile before the first claims with it.
        const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same phone clinic");
        await verifyPhone(tx, samePhone, phone);
        await verifyPhone(tx, first, phone);
        expect(await claimTrial(tx, first)).toBeTruthy();
        await tx.delete(businesses).where(eq(businesses.id, first.businessId));
        await tx.delete(users).where(eq(users.id, first.userId));
        expect((await marks(tx)).map((mark) => mark.trial_id)).toEqual([null]);

        // The same email signs up again, as a new account, with a new mobile.
        const returning = await ownerWithEmail(tx, email, "Returning clinic");
        await verifyPhone(tx, returning, "+14165550178");
        expect(await claimRefusal(claimTrial(tx, returning))).toBe("trial_already_used");
        // The account that verified the same mobile gets no trial with it.
        expect(await outlook(tx, samePhone, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        expect(await claimRefusal(claimTrial(tx, samePhone))).toBe("trial_already_used");
        // A purchase that failed used up nothing, deleted or not: the same mobile and device start a trial again.
        const failing = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Failed clinic");
        await verifyPhone(tx, failing, "+14165550179");
        const failedClaim = await claimTrial(tx, failing, { deviceHash: "device-failed" });
        await as(tx, "lobbystack_worker", db => failNumberProvisioning({ db }, { businessId: failing.businessId, claimId: failedClaim, unavailable: true }));
        await tx.delete(businesses).where(eq(businesses.id, failing.businessId));
        const retry = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Retry clinic");
        await verifyPhone(tx, retry, "+14165550179");
        expect(await claimTrial(tx, retry, { deviceHash: "device-failed" })).toBeTruthy();
      });
    });

    it("gives a trial with a verified mobile once per device in 30 days too", async () => {
      await rollbackTest(async (tx) => {
        const first = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Mobile clinic");
        await verifyPhone(tx, first, "+14165550178");
        expect(await claimTrial(tx, first, { deviceHash: "device-mobile" })).toBeTruthy();
        expect((await tx.select({ deviceHash: numberTrials.deviceHash, browserTimezone: numberTrials.browserTimezone }).from(numberTrials).where(eq(numberTrials.businessId, first.businessId)))[0]).toEqual({ deviceHash: "device-mobile", browserTimezone: toronto });
        const second = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Second mobile clinic");
        await verifyPhone(tx, second, "+14165550179");
        expect(await outlook(tx, { ...second, deviceHash: "device-mobile" }, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_device_limited" });
        await expect(search(tx, { ...second, deviceHash: "device-mobile" }, { ipCountry: "CA" })).rejects.toMatchObject({ reason: "trial_device_limited" });
        // An offer searched without the cookie still can't claim from that device.
        const early = await search(tx, second, { ipCountry: "CA" });
        expect(await claimRefusal(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...second, deviceHash: "device-mobile", ipCountry: "CA", claimToken: early.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() })))).toBe("trial_device_limited");
        expect(await claimTrial(tx, second, { deviceHash: "device-mobile-2" })).toBeTruthy();
      });
    });

    it("clears a mark's network and device after 31 days and its email after 12 months, keeps a phone's mark 36 months, and drops old device sightings", async () => {
      await rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const owner = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Pruned clinic");
        await verifyPhone(tx, owner, "+14165550181");
        expect(await claimTrial(tx, owner, { deviceHash: "device-pruned" })).toBeTruthy();
        // A mark from before every trial needed a mobile.
        await tx.execute(sql`insert into public.number_trial_marks(user_hash, phone_hash, ip_hash, device_hash) values ('old-user-hash', null, 'network-old', null)`);
        // A failed trial's mark, which no check counts.
        await tx.execute(sql`insert into public.number_trial_marks(user_hash, phone_hash, failed, created_at) values ('failed-user-hash', 'failed-phone-hash', true, now() - interval '2 days')`);
        // A device's country sightings: the trial's device, and one seen 13 months ago.
        await tx.execute(sql`insert into public.number_country_sightings(device_hash, country, first_seen_at) values ('device-sighted-long-ago', 'CA', now() - interval '13 months')`);
        const deviceSightings = async () => (await tx.execute<{ device_hash: string }>(sql`select device_hash from public.number_country_sightings where device_hash in ('device-sighted-long-ago', ${"device-pruned"}) order by device_hash`)).rows.map((row) => row.device_hash);
        const now = new Date();
        const day = 86_400_000;
        // The failed trial's mark goes a day after its claim.
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now }))).toEqual({ deleted: 1 });
        await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 30 * day) }));
        expect(await marks(tx)).toMatchObject([{ device_hash: "device-pruned" }, { ip_hash: "network-old" }]);
        // The sweep deletes a device sighting older than 12 months, and keeps a newer one.
        expect(await deviceSightings()).toEqual(["device-pruned"]);
        await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 32 * day) }));
        expect(await marks(tx)).toMatchObject([{ ip_hash: null, device_hash: null }, { ip_hash: null, device_hash: null }]);
        // After 12 months the mark without a phone goes, and the phone's mark keeps only its phone hash.
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 367 * day) }))).toEqual({ deleted: 1 });
        expect(await marks(tx)).toMatchObject([{ phone_hash: expect.any(String), user_hash: null }]);
        expect(await deviceSightings()).toEqual([]);
        // The phone still backs its one trial for that time.
        const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same phone later");
        await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...samePhone, phoneE164: "+14165550181", countryCode: "CA" }, verify))).rejects.toMatchObject({ status: 422, reason: "trial_phone_used" });
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 35 * 30 * day) }))).toEqual({ deleted: 0 });
        // 36 months after the trial started, the mark goes.
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 37 * 31 * day) }))).toEqual({ deleted: 1 });
        expect(await marks(tx)).toEqual([]);
        // Only the worker prunes, and no runtime role reads the marks.
        await expect(as(tx, "lobbystack_app", db => pruneNumberTrialMarks({ db }))).rejects.toThrow();
        await expect(as(tx, "lobbystack_app", async (db) => await db.execute(sql`select count(*) from public.number_trial_marks`))).rejects.toThrow();
      });
    });

    const markKeys = async (tx: DatabaseTransaction) => (await tx.execute<{ user_hash: string | null; phone_hash: string | null; user_key: string | null; phone_key: string | null; key_version: number | null }>(sql`select user_hash, phone_hash, user_key, phone_key, key_version from public.number_trial_marks order by created_at, user_key collate "C", phone_key collate "C"`)).rows;
    /** Gives the owner a verified mobile the way a phone step would, without the step's own trial check. */
    async function verifiedElsewhere(tx: DatabaseTransaction, owner: { userId: string; businessId: string }, phoneE164: string) {
      await tx.update(users).set({ phone: phoneE164, phoneVerifiedAt: new Date() }).where(eq(users.id, owner.userId));
      await tx.insert(onboardingPhoneVerifications).values({ businessId: owner.businessId, userId: owner.userId, phoneE164, countryCode: "CA", lineType: "mobile", status: "approved", approvedAt: new Date(), expiresAt: new Date(Date.now() + 600_000), requestFingerprint: "elsewhere" });
    }
    /** The claim function called directly, with keys or, for the previous admin, without (9 arguments). */
    const reserveDirect = (tx: DatabaseTransaction, owner: { userId: string; businessId: string }, phoneE164: string, keys?: { userKey: string | null; phoneKey: string | null }) => {
      const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, verifiedPhone: phoneE164 });
      return as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId: owner.userId, businessId: owner.businessId, actorType: "operator" }, async (inner) => {
        await (keys
          ? inner.execute(sql`SELECT app.reserve_trial_number_claim(${owner.businessId}::uuid, ${owner.userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${null}::text, ${null}::text, ${toronto}::text, ${1}::smallint, ${keys.userKey}::text, ${keys.phoneKey}::text)`)
          : inner.execute(sql`SELECT app.reserve_trial_number_claim(${owner.businessId}::uuid, ${owner.userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${null}::text, ${null}::text, ${toronto}::text)`));
      }));
    };
    /** The exception a database function raised, or null when the call went through. */
    const sqlRefusal = async (call: Promise<unknown>) => await call.then(() => null, (error: { message?: string; cause?: { message?: string } }) => error.cause?.message ?? error.message ?? null);
    /** The checks the previous admin calls, without keys. */
    const previousAdminChecks = (tx: DatabaseTransaction, owner: { userId: string; businessId: string }, phoneE164: string) => as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId: owner.userId, businessId: owner.businessId, actorType: "operator" }, async (inner) => ({
      used: (await inner.execute<{ used: boolean }>(sql`SELECT app.number_trial_used(${owner.businessId}::uuid, ${owner.userId}::uuid) AS used`)).rows[0]?.used,
      phoneUsed: (await inner.execute<{ used: boolean }>(sql`SELECT app.number_trial_phone_used(${owner.businessId}::uuid, ${owner.userId}::uuid, ${phoneE164}) AS used`)).rows[0]?.used,
    })));

    it("keys a trial's mark under NUMBER_TRIAL_MARK_SECRET, and the key alone refuses a second trial for the same email and phone", async () => {
      await withMarkSecret(async () => rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const email = `${randomUUID()}@example.invalid`;
        const phone = "+14165550191";
        const first = await ownerWithEmail(tx, email, "Keyed clinic");
        await verifyPhone(tx, first, phone);
        expect(await claimTrial(tx, first)).toBeTruthy();
        const userKey = numberTrialMarkKey(markSecret, "user", email);
        const phoneKey = numberTrialMarkKey(markSecret, "phone", phone);
        expect((await tx.select({ userKey: numberTrials.userKey, phoneKey: numberTrials.phoneKey, keyVersion: numberTrials.keyVersion }).from(numberTrials).where(eq(numberTrials.businessId, first.businessId)))[0]).toEqual({ userKey, phoneKey, keyVersion: 1 });
        // The mark keeps the keys and no unsalted hash of either value.
        expect(await markKeys(tx)).toEqual([{ user_hash: null, phone_hash: null, user_key: userKey, phone_key: phoneKey, key_version: 1 }]);
        await tx.delete(businesses).where(eq(businesses.id, first.businessId));
        await tx.delete(users).where(eq(users.id, first.userId));
        const mark = JSON.stringify(await markKeys(tx));
        expect(mark).not.toContain(email);
        expect(mark).not.toContain(phone);

        // The same email signs up again, with a new mobile: the number step and the claim refuse it.
        const returning = await ownerWithEmail(tx, email, "Returning keyed clinic");
        expect(await outlook(tx, returning, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        await verifyPhone(tx, returning, "+14165550192");
        expect(await outlook(tx, returning, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        expect(await sqlRefusal(reserveDirect(tx, returning, "+14165550192", { userKey, phoneKey: numberTrialMarkKey(markSecret, "phone", "+14165550192") }))).toBe("trial_already_used");
        // Another account gets no text for the same mobile, nor a trial with it verified some other way.
        const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same keyed phone");
        await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...samePhone, phoneE164: phone, countryCode: "CA" }, verify))).rejects.toMatchObject({ status: 422, reason: "trial_phone_used" });
        await verifiedElsewhere(tx, samePhone, phone);
        expect(await outlook(tx, samePhone, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
        expect(await sqlRefusal(reserveDirect(tx, samePhone, phone, { userKey: null, phoneKey }))).toBe("trial_already_used");
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, samePhone.businessId))).toEqual([]);
      }));
    });

    it("records no keys without the secret, and a mark with only the unsalted hashes still refuses once the secret is set, through the old calls too", async () => {
      await rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const email = `${randomUUID()}@example.invalid`;
        const phone = "+14165550193";
        const first = await ownerWithEmail(tx, email, "Unkeyed clinic");
        await verifyPhone(tx, first, phone);
        // With the secret unset, the claim works as before and keys nothing.
        expect(await withMarkSecret(async () => await claimTrial(tx, first), null)).toBeTruthy();
        expect((await tx.select({ userKey: numberTrials.userKey, phoneKey: numberTrials.phoneKey, keyVersion: numberTrials.keyVersion }).from(numberTrials).where(eq(numberTrials.businessId, first.businessId)))[0]).toEqual({ userKey: null, phoneKey: null, keyVersion: null });
        expect(await markKeys(tx)).toEqual([{ user_hash: expect.any(String), phone_hash: expect.any(String), user_key: null, phone_key: null, key_version: null }]);
        await tx.delete(businesses).where(eq(businesses.id, first.businessId));
        await tx.delete(users).where(eq(users.id, first.userId));

        await withMarkSecret(async () => {
          // The same email, by the unsalted hash.
          const returning = await ownerWithEmail(tx, email, "Returning unkeyed clinic");
          await verifyPhone(tx, returning, "+14165550194");
          expect(await outlook(tx, returning, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
          expect(await claimRefusal(claimTrial(tx, returning))).toBe("trial_already_used");
          // The same mobile, by the unsalted hash.
          const samePhone = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Same unkeyed phone");
          await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...samePhone, phoneE164: phone, countryCode: "CA" }, verify))).rejects.toMatchObject({ status: 422, reason: "trial_phone_used" });
          await verifiedElsewhere(tx, samePhone, phone);
          expect(await sqlRefusal(reserveDirect(tx, samePhone, phone, { userKey: null, phoneKey: numberTrialMarkKey(markSecret, "phone", phone) }))).toBe("trial_already_used");
          // The previous admin's calls, without keys, read the same marks.
          expect(await previousAdminChecks(tx, returning, phone)).toEqual({ used: true, phoneUsed: true });
          expect(await sqlRefusal(reserveDirect(tx, samePhone, phone))).toBe("trial_already_used");
          // And still claim a trial where no mark stands, with keys left empty.
          const fresh = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Previous admin keyed clinic");
          await verifyPhone(tx, fresh, "+14165550195");
          expect(await previousAdminChecks(tx, fresh, "+14165550195")).toEqual({ used: false, phoneUsed: false });
          await reserveDirect(tx, fresh, "+14165550195");
          expect((await tx.select({ userKey: numberTrials.userKey, phoneKey: numberTrials.phoneKey, keyVersion: numberTrials.keyVersion }).from(numberTrials).where(eq(numberTrials.businessId, fresh.businessId)))[0]).toEqual({ userKey: null, phoneKey: null, keyVersion: null });
        });
      });
    });

    it("clears a mark's email key with its hash after 12 months and keeps a keyed phone's mark 36 months", async () => {
      await withMarkSecret(async () => rollbackTest(async (tx) => {
        await clearOtherMarks(tx);
        const owner = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, "Pruned keyed clinic");
        await verifyPhone(tx, owner, "+14165550196");
        expect(await claimTrial(tx, owner)).toBeTruthy();
        // Marks with keys and no unsalted hashes: one with a phone, one without.
        await tx.execute(sql`insert into public.number_trial_marks(user_key, phone_key, key_version) values ('user-key-with-phone', 'phone-key-only', 1), ('user-key-without-phone', null, 1)`);
        const now = new Date();
        const day = 86_400_000;
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 300 * day) }))).toEqual({ deleted: 0 });
        expect((await markKeys(tx)).map((mark) => mark.user_key)).toEqual([expect.any(String), "user-key-with-phone", "user-key-without-phone"]);
        // After 12 months the mark without a phone goes, and the others keep only their phone.
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 367 * day) }))).toEqual({ deleted: 1 });
        expect(await markKeys(tx)).toEqual([
          { user_hash: null, user_key: null, phone_hash: null, phone_key: numberTrialMarkKey(markSecret, "phone", "+14165550196"), key_version: 1 },
          { user_hash: null, user_key: null, phone_hash: null, phone_key: "phone-key-only", key_version: 1 },
        ]);
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 35 * 30 * day) }))).toEqual({ deleted: 0 });
        expect(await as(tx, "lobbystack_worker", db => pruneNumberTrialMarks({ db }, { now: new Date(now.getTime() + 37 * 31 * day) }))).toEqual({ deleted: 2 });
        expect(await markKeys(tx)).toEqual([]);
      }));
    });

    it("counts a network's trials in the last 30 days, at the claim and in app.number_trial_ip_used", async () => {
      await rollbackTest(async (tx) => {
        const network = `network-${randomUUID()}`;
        const owners = [];
        for (let index = 0; index < 4; index += 1) {
          const owner = await ownerWithEmail(tx, `${randomUUID()}@example.invalid`, `Network clinic ${index}`);
          await verifiedElsewhere(tx, owner, `+141655502${index}5`);
          owners.push({ ...owner, phoneE164: `+141655502${index}5` });
        }
        const ipUsed = (owner: { userId: string; businessId: string }) => as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId: owner.userId, businessId: owner.businessId, actorType: "operator" }, async (inner) => (await inner.execute<{ used: boolean }>(sql`SELECT app.number_trial_ip_used(${owner.businessId}::uuid, ${owner.userId}::uuid, ${network}) AS used`)).rows[0]?.used));
        const reserveFromNetwork = (owner: { userId: string; businessId: string; phoneE164: string }) => as(tx, "lobbystack_app", db => withBusinessTransaction(db, { userId: owner.userId, businessId: owner.businessId, actorType: "operator" }, async (inner) => {
          const selection = JSON.stringify({ countryCode: "CA", kind: "local", trial: true, verifiedPhone: owner.phoneE164 });
          await inner.execute(sql`SELECT app.reserve_trial_number_claim(${owner.businessId}::uuid, ${owner.userId}::uuid, ${trialNumber}, ${selection}::jsonb, ${"token-hash"}, ${randomUUID()}, ${network}::text, ${null}::text, ${toronto}::text, ${null}::smallint, ${null}::text, ${null}::text)`);
        }));
        for (const owner of owners.slice(0, 3)) {
          expect(await ipUsed(owner)).toBe(false);
          expect(await sqlRefusal(reserveFromNetwork(owner))).toBeNull();
        }
        expect(await ipUsed(owners[3]!)).toBe(true);
        expect(await sqlRefusal(reserveFromNetwork(owners[3]!))).toContain("trial_ip_limited");
        // A trial from more than 30 days ago, or one whose purchase failed, doesn't count.
        await tx.execute(sql`update public.number_trial_marks set created_at = now() - interval '31 days' where ip_hash = ${network} and trial_id = (select id from public.number_trials where business_id = ${owners[0]!.businessId}::uuid)`);
        expect(await ipUsed(owners[3]!)).toBe(false);
        await tx.execute(sql`update public.number_trial_marks set created_at = now() where ip_hash = ${network}`);
        await tx.update(numberTrials).set({ status: "failed" }).where(eq(numberTrials.businessId, owners[1]!.businessId));
        expect(await sqlRefusal(reserveFromNetwork(owners[3]!))).toBeNull();
      });
    });

    it("checks the country again at the claim, so a network switched after the search gets the plans", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Switching clinic");
        await verifyMobile(tx, owner);
        const offered = await search(tx, owner, { ipCountry: "CA" });
        const claim = (ipCountry: string) => as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry }));
        await expect(claim("US")).rejects.toMatchObject({ status: 409, reason: "trial_country_mismatch" });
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
        expect(await outlook(tx, owner, { ipCountry: "US" })).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
        await expect(search(tx, owner, { ipCountry: "US" })).rejects.toMatchObject({ status: 409, reason: "trial_country_mismatch" });
        expect(await search(tx, owner, { ipCountry: "CA" })).toMatchObject({ trial: true, countryFixed: true, market: { countryCode: "CA" } });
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
        expect(await state("CA")).toEqual({ status: "available", phoneVerified: false });
        // A network in another country than the browser still verifies first; the mobile's country decides after.
        expect(await state("US")).toEqual({ status: "available", phoneVerified: false });
        // A deployment that trusts no country offers it as before.
        expect(await state()).toEqual({ status: "available", phoneVerified: false });
        for (const country of ["BD", "PK", "EG"]) expect(await state(country)).toEqual({ status: "none" });
        expect(await state("IR")).toEqual({ status: "none", refusal: "number_country_restricted" });
        // A verified mobile's trial is in its own country, so only there.
        await verifyMobile(tx, owner);
        expect(await state("CA")).toEqual({ status: "available", phoneVerified: true });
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
        expect(await outlook(tx, owner, { ipCountry: "CA" })).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
        await expect(search(tx, owner, { ipCountry: "CA" })).rejects.toMatchObject({ status: 409, reason: "trial_not_available" });
        expect((await tx.select({ websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]?.websiteUrl).toBe("https://tempomailusa.com/");
        // Its own site gets the trial.
        await tx.update(businesses).set({ websiteUrl: "https://disposable-website-clinic.example/" }).where(eq(businesses.id, owner.businessId));
        expect(await outlook(tx, owner, { ipCountry: "CA" })).toEqual({ verificationNeeded: true, refusal: null });
      });
    });

    it("asks for a mobile when the deployment trusts no country, or the edge can't place the caller", async () => {
      await rollbackTest(async (tx) => {
        const owner = await onNumberStep(tx, "Untrusted clinic");
        expect(await outlook(tx, owner, {})).toEqual({ verificationNeeded: true, refusal: null });
        await expect(search(tx, owner, {})).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });
        await expect(search(tx, owner, { ipCountry: "T1" })).rejects.toMatchObject({ status: 409, code: "phone_verification_required" });
      });
    });

    it("gives no number from a sanctioned country, free or paid", async () => {
      await rollbackTest(async (tx) => {
        const trialOwner = await onNumberStep(tx, "Sanctioned trial clinic");
        expect(await outlook(tx, trialOwner, { ipCountry: "IR" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        await expect(search(tx, trialOwner, { ipCountry: "IR" })).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
        // An offer signed elsewhere doesn't claim from there either.
        await verifyMobile(tx, trialOwner);
        const offered = await search(tx, trialOwner, { ipCountry: "CA" });
        await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...trialOwner, claimToken: offered.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "IR" }))).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });

        // This owner's browser is in New York, so its numbers are US ones.
        const paidOwner = await onNumberStep(tx, "Sanctioned paid clinic", "America/New_York");
        const { businessId } = paidOwner;
        await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: "starter", subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan: "starter", subscriptionState: "active" } });
        expect(await outlook(tx, paidOwner, { ipCountry: "SY" })).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        await expect(search(tx, paidOwner, { ipCountry: "SY" })).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
        // The same paid business searches fine from elsewhere: on a plan, the browser's country decides and the network's doesn't matter.
        const paid = await search(tx, paidOwner, { ipCountry: "FR" }, { countryCode: "CA", kind: "local" });
        expect(paid).toMatchObject({ trial: false, countryFixed: true, market: { countryCode: "US" } });
        await expect(as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...paidOwner, claimToken: paid.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID(), ipCountry: "KP" }))).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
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
        return await reserveOnboardingNumberClaim({ db }, { ...owner, claimToken: search.numbers[0]!.claimToken, claimTokenSecret, idempotencyKey: randomUUID() });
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
      await expect(as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { userId, businessId, phoneE164: "+33612345678", countryCode: "FR" }, voip))).rejects.toMatchObject({ reason: "phone_country_unsupported" });
      for (let index = 0; index < 5; index += 1) await expect(start(`+1416555020${index}`)).rejects.toMatchObject({ reason: "phone_voip_refused" });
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
      await expect(start("+14165550301", { ...verify, lookupLineType: async () => "nonFixedVoip" })).rejects.toMatchObject({ reason: "phone_voip_refused" });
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
    beforeEach(() => {
      vi.stubEnv("HOST_FREE_NUMBER_TRIALS_ENABLED", "true");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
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
    const network = (_owner: { businessId: string }) => ({ ipCountry: "US" });
    const usInventory = { listAvailablePhoneNumbers: async () => [{ phoneE164: "+12125550188", countryCode: "US", capabilities: { sms: false, voice: true } }] };
    const outlookFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string) =>
      as(tx, "lobbystack_app", db => onboardingNumberTrialOutlook({ db }, { ...owner, ...network(owner), browserTimezone })).then(({ verificationNeeded, refusal }) => ({ verificationNeeded, refusal }));
    const searchFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string) =>
      as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...owner, ...network(owner), browserTimezone, claimTokenSecret }, usInventory));
    /** A trial offer for a US number, signed as the dashboard signs one, which a refused search would never have made. */
    async function usTrialOffer(owner: { userId: string; businessId: string }) {
      const [offer] = await offerBusinessNumbers({ userId: owner.userId, businessId: owner.businessId, purpose: "onboarding", eligibility: { market: { countryCode: "US", source: "selection" }, trial: { verifiedPhone: "+13125550100" }, countryFixed: true, smsRequired: false, countryLocked: true }, claimTokenSecret, via: "dashboard" }, usInventory);
      return offer!.claimToken;
    }
    const claimFrom = (tx: DatabaseTransaction, owner: { userId: string; businessId: string; deviceHash: string }, browserTimezone: string, claimToken: string) =>
      as(tx, "lobbystack_app", db => reserveOnboardingNumberClaim({ db }, { ...owner, ...network(owner), browserTimezone, claimToken, claimTokenSecret, idempotencyKey: randomUUID() })).then(() => "claimed", (error: { reason?: string; code?: string }) => error.reason ?? error.code);

    it("refuses an account that first reported a blocked country, then switches its time zone to the US", async () => {
      await rollbackTest(async (tx) => {
        const mismatchEvents = async (businessId: string) => (await tx.select({ properties: productEvents.properties }).from(productEvents).where(sql`${productEvents.businessId} = ${businessId} and ${productEvents.name} = 'billing.number_country_mismatch'`)).map((row) => row.properties);
        const owner = await signUp(tx, "Asia/Dhaka", "device-replay-a");
        expect(await outlookFrom(tx, owner, "Asia/Dhaka")).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
        // The same account, now on Los Angeles time behind a US network.
        expect(await outlookFrom(tx, owner, "America/Los_Angeles")).toEqual({ verificationNeeded: false, refusal: "number_country_mismatch" });
        expect(await as(tx, "lobbystack_app", db => getNumberTrialState({ db }, { ...owner, ipCountry: "US", browserTimezone: "America/Los_Angeles" }))).toEqual({ status: "none", refusal: "number_country_mismatch" });
        await expect(searchFrom(tx, owner, "America/Los_Angeles")).rejects.toMatchObject({ status: 403, reason: "number_country_mismatch" });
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
        await expect(searchFrom(tx, fresh, "America/Phoenix")).rejects.toMatchObject({ status: 409, reason: "trial_not_available" });
        expect(await claimFrom(tx, fresh, "America/Phoenix", await usTrialOffer(fresh))).toBe("trial_not_available");
        expect(await tx.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, fresh.businessId))).toEqual([]);
      });
    });

    it("gives an account that signs up in the US a trial number there", async () => {
      await rollbackTest(async (tx) => {
        const owner = await signUp(tx, "America/Chicago", "device-us");
        expect(await outlookFrom(tx, owner, "America/Chicago")).toEqual({ verificationNeeded: true, refusal: null });
        const { attemptId } = await as(tx, "lobbystack_app", db => startOnboardingPhoneVerification({ db }, { ...owner, phoneE164: "+13125550100", countryCode: "US" }, verify));
        await as(tx, "lobbystack_app", db => checkOnboardingPhoneVerificationCode({ db }, { ...owner, attemptId, code: "123456" }, verify));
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
        await expect(searchFrom(tx, owner, "America/New_York")).rejects.toMatchObject({ reason: "number_country_mismatch" });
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
        await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...member, ...network(member), browserTimezone: "Europe/Belgrade", claimTokenSecret }, canadian))).rejects.toMatchObject({ reason: "number_country_mismatch" });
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
        await expect(as(tx, "lobbystack_app", db => searchBusinessNumberInventory({ db }, { ...india, ipCountry: "IR", selection: { countryCode: "US", kind: "local" }, claimTokenSecret }, usInventory))).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
        await expect(as(tx, "lobbystack_app", db => skipOnboardingNumber({ db }, { ...india, ipCountry: "IR" }))).rejects.toMatchObject({ status: 403, reason: "number_country_restricted" });
        await as(tx, "lobbystack_app", db => skipOnboardingNumber({ db }, india));
        expect((await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, owner.businessId)))[0]).toEqual({ stage: "complete" });
      });
    });
  });
});
