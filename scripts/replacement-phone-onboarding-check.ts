import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { billingAccounts, businessMemberships, businesses, createDatabaseClient, onboardingNumberClaimEvents, phoneNumbers, users, withBusinessTransaction } from "@lobbystack/db";
import { checkOnboardingPhoneVerificationCode, claimNumberProvisioning, completeNumberProvisioning, reserveOnboardingNumberClaim, reserveReplacementNumberClaim, searchBusinessNumberInventory, skipOnboardingNumber, startOnboardingPhoneVerification, type NumberSelection, type OnboardingPhoneVerifyProvider } from "@lobbystack/domain";
import { handleJob } from "../apps/worker/src/handlers";

function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

async function main(): Promise<void> {
  const auth = createDatabaseClient("lobbystack_auth"); const app = createDatabaseClient("lobbystack_app"); const worker = createDatabaseClient("lobbystack_worker");
  const userId = randomUUID(); const businessId = randomUUID(); const foreignBusinessId = randomUUID();
  // Two owners on Free, each in a workspace of their own, for the free trial's mobile.
  const trialOwners = [{ userId: randomUUID(), businessId: randomUUID() }, { userId: randomUUID(), businessId: randomUUID() }] as const;
  try {
    await auth.db.insert(users).values({ id: userId, email: `${userId}@example.test`, normalizedEmail: `${userId}@example.test` });
    for (const id of [businessId, foreignBusinessId]) await withBusinessTransaction(worker.db, { businessId: id, actorType: "worker" }, async (tx) => { await tx.insert(businesses).values({ id, slug: `phone-${id}`, name: "Phone certification", timezone: "America/Toronto", businessType: "test", onboardingStage: "phone_number" }); if (id === businessId) { await tx.insert(businessMemberships).values({ businessId: id, userId, role: "business_owner", status: "active" }); await tx.insert(billingAccounts).values({ businessId: id, billingKey: `business:${id}`, plan: "starter", subscriptionState: "active" }); } });

    const secret = "phone-certification-secret-at-least-32-characters";
    // The dashboard sends the browser's time zone, and a cloud business's team
    // gets numbers only in that zone's country.
    const browserTimezone = "America/Toronto";
    // A neutral refusal shows a public code; the check reads the reason behind it.
    const refusalCode = async (run: Promise<unknown>) => await run.then(() => "", (error: unknown) => String((error as { reason?: unknown }).reason ?? (error as { code?: unknown }).code));

    // A paid plan's number search needs no personal verified phone. The
    // browser's time zone picks the market, and the chooser can't change it.
    const searched: Array<{ countryCode: string; areaCode?: string }> = [];
    const browserMarket = await searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async selection => { searched.push(selection); return [{ phoneE164: "+14165550111", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }]; } });
    assert(browserMarket.market.countryCode === "CA" && browserMarket.countryFixed && searched[0]?.countryCode === "CA", "Number search did not derive the market from the browser's time zone.");
    // A selection of another country searches the browser's country instead, and
    // an offer made for another country is refused at the claim.
    const otherCountry = await searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone, selection: { countryCode: "US" }, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async selection => [{ phoneE164: "+12125550123", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }] });
    assert(otherCountry.market.countryCode === "CA" && otherCountry.countryFixed, "A selection of another country moved a business operator's market.");
    // The country is the account's first-sighted one: a later time zone in another country gets no number, and an offer made in Canada can't be claimed from there.
    const caOffer = otherCountry.numbers[0]!.claimToken;
    assert(await refusalCode(searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone: "America/New_York", claimTokenSecret: secret }, { listAvailablePhoneNumbers: async () => [] })) === "number_country_mismatch", "A search from a time zone in another country than the first sighting was accepted.");
    assert(await refusalCode(reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId, browserTimezone: "America/New_York", claimToken: caOffer, claimTokenSecret: secret, idempotencyKey: "certification-other-country" })) === "number_country_mismatch", "A number was claimed from a time zone in another country than the first sighting.");
    assert(await refusalCode(searchBusinessNumberInventory({ db: app.db }, { userId, businessId, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async () => [] })) === "number_country_unknown", "A number search without the browser's time zone was accepted.");
    // A browser in a country without numbers is refused; for this account, first seen in Canada, as a time zone in another country.
    const unsupportedCountry = await refusalCode(searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone: "Europe/Paris", selection: { countryCode: "FR" } as unknown as Partial<NumberSelection>, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async () => [] }));
    assert(unsupportedCountry === "number_country_mismatch", "An unsupported country was accepted for number search.");

    const areaCodeSearches: Array<{ areaCode?: string }> = [];
    const offers = (await searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone, selection: { countryCode: "CA", areaCode: "416" }, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async (selection) => { areaCodeSearches.push(selection); return [{ phoneE164: "+14165550199", locality: "Toronto", region: "ON", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }]; } })).numbers;
    assert(offers.length === 1 && offers[0]?.claimToken && areaCodeSearches[0]?.areaCode === "416", "Signed number offer was not issued for the explicit area code.");
    const claimId = await reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId, browserTimezone, claimToken: offers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "certification-claim" });
    const duplicateClaimId = await reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId, browserTimezone, claimToken: offers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "certification-claim" });
    assert(claimId === duplicateClaimId, "Claim reservation was not idempotent.");
    const provision = await claimNumberProvisioning({ db: worker.db }, { businessId, claimId });
    assert(provision?.e164 === "+14165550199", "Worker could not claim number provisioning.");
    const phoneNumberId = await completeNumberProvisioning({ db: worker.db }, { businessId, claimId, e164: provision.e164, providerPhoneId: "PN_certification", voiceUrl: "https://app.test/voice", smsUrl: "https://app.test/sms" });
    const persistedNumber = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => (await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0]);
    assert(persistedNumber?.status === "active" && persistedNumber.providerPhoneId === "PN_certification", "Provisioned phone number was not persisted.");

    const replacementOffers = (await searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone, purpose: "replacement", claimTokenSecret: secret }, { listAvailablePhoneNumbers: async (selection) => [{ phoneE164: "+14165550200", locality: "Toronto", region: "ON", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }] })).numbers;
    const replacementClaimId = await reserveReplacementNumberClaim({ db: app.db }, { userId, businessId, browserTimezone, claimToken: replacementOffers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "certification-replacement" });
    const duplicateReplacementClaimId = await reserveReplacementNumberClaim({ db: app.db }, { userId, businessId, browserTimezone, claimToken: replacementOffers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "certification-replacement" });
    assert(replacementClaimId === duplicateReplacementClaimId, "Replacement reservation was not idempotent.");
    const replacementProvision = await claimNumberProvisioning({ db: worker.db }, { businessId, claimId: replacementClaimId });
    assert(replacementProvision?.e164 === "+14165550200", "Worker could not claim replacement provisioning.");
    const replacementNumberId = await completeNumberProvisioning({ db: worker.db }, { businessId, claimId: replacementClaimId, e164: replacementProvision.e164, providerPhoneId: "PN_replacement", voiceUrl: "https://app.test/voice", smsUrl: "https://app.test/sms" });
    const replacementState = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => ({ business: (await tx.select().from(businesses).where(eq(businesses.id, businessId)))[0], oldNumber: (await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0], newNumber: (await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id, replacementNumberId)))[0] }));
    const retirementDelay = (replacementState.oldNumber?.reclaimScheduledAt?.getTime() ?? 0) - Date.now();
    assert(replacementState.business?.phoneNumberReplacementUsedAt && !replacementState.business.phoneNumberReplacementReservedAt, "Replacement entitlement was not consumed atomically.");
    assert(replacementState.oldNumber?.status === "active" && replacementState.oldNumber.reclaimReason === "replacement" && retirementDelay > 29 * 24 * 60 * 60_000, "Previous number did not receive a 30-day retirement window.");
    assert(replacementState.newNumber?.status === "active" && replacementState.newNumber.providerPhoneId === "PN_replacement", "Replacement number was not activated before retirement.");
    let secondReplacementDenied = false; try { await searchBusinessNumberInventory({ db: app.db }, { userId, businessId, browserTimezone, purpose: "replacement", claimTokenSecret: secret }, { listAvailablePhoneNumbers: async () => [] }); } catch { secondReplacementDenied = true; }
    assert(secondReplacementDenied, "A second replacement was not denied.");
    await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => { await tx.update(phoneNumbers).set({ reclaimScheduledAt: new Date() }).where(and(eq(phoneNumbers.id, phoneNumberId), eq(phoneNumbers.businessId, businessId))); });
    const releasedProviderIds: string[] = [];
    await handleJob({ jobId: randomUUID(), type: "phoneNumber.reclaim", queue: "maintenance", businessId, payload: { phoneNumberId }, trace: {}, idempotencyKey: `certification-reclaim:${phoneNumberId}`, scheduled: false }, { domain: { db: worker.db }, telephony: { forNumber: () => ({ carrier: "twilio", inventory: { releasePhoneNumber: async ({ providerPhoneId }: { providerPhoneId: string }) => { releasedProviderIds.push(providerPhoneId); } } as never }) } });
    const reclaimedState = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => ({ oldNumber: (await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id, phoneNumberId)))[0], newNumber: (await tx.select().from(phoneNumbers).where(eq(phoneNumbers.id, replacementNumberId)))[0] }));
    assert(releasedProviderIds.length === 1 && releasedProviderIds[0] === "PN_certification", "Reclaim did not release the retired number by its provider SID.");
    assert(reclaimedState.oldNumber?.status === "reclaimed" && reclaimedState.newNumber?.status === "active", "Reclaim affected the replacement number.");

    // A completed workspace can still revisit number selection and stay complete.
    await withBusinessTransaction(worker.db, { businessId: foreignBusinessId, actorType: "worker" }, async (tx) => {
      await tx.insert(businessMemberships).values({ businessId: foreignBusinessId, userId, role: "business_owner", status: "active" });
      await tx.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, foreignBusinessId));
      await tx.insert(billingAccounts).values({ businessId: foreignBusinessId, billingKey: `business:${foreignBusinessId}`, plan: "starter", subscriptionState: "active" });
    });
    await skipOnboardingNumber({ db: app.db }, { userId, businessId: foreignBusinessId, browserTimezone });
    const revisitOffers = (await searchBusinessNumberInventory({ db: app.db }, { userId, businessId: foreignBusinessId, browserTimezone, claimTokenSecret: secret }, { listAvailablePhoneNumbers: async selection => [{ phoneE164: "+14165550201", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }] })).numbers;
    let quotaBlocked = false;
    try { await reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId: foreignBusinessId, browserTimezone, claimToken: revisitOffers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "revisit-quota" }); } catch { quotaBlocked = true; }
    assert(quotaBlocked, "Revisiting onboarding bypassed the daily phone purchase quota.");
    await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async tx => tx.update(onboardingNumberClaimEvents).set({ purchasedAt: new Date(Date.now() - 2 * 24 * 60 * 60_000) }).where(eq(onboardingNumberClaimEvents.businessId, businessId)));
    const revisitClaimId = await reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId: foreignBusinessId, browserTimezone, claimToken: revisitOffers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "revisit-complete" });
    // A completed workspace has no stage gate, so only the claim itself stops a second purchase.
    let secondClaimError = "";
    try { await reserveOnboardingNumberClaim({ db: app.db }, { userId, businessId: foreignBusinessId, browserTimezone, claimToken: revisitOffers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "revisit-second" }); } catch (error) { secondClaimError = String((error as { code?: unknown }).code); }
    assert(secondClaimError.includes("number_claim_in_progress"), "A second number claim was reserved while the first was still in progress.");
    const getRevisitStage = async () => await withBusinessTransaction(worker.db, { businessId: foreignBusinessId, actorType: "worker" }, async tx => (await tx.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, foreignBusinessId)))[0]?.stage);
    assert(await getRevisitStage() === "complete", "Revisiting number selection regressed completed onboarding.");
    await claimNumberProvisioning({ db: worker.db }, { businessId: foreignBusinessId, claimId: revisitClaimId });
    await completeNumberProvisioning({ db: worker.db }, { businessId: foreignBusinessId, claimId: revisitClaimId, e164: "+14165550201", providerPhoneId: "PN_revisit", voiceUrl: "https://app.test/voice", smsUrl: "https://app.test/sms" });
    assert(await getRevisitStage() === "complete", "Late phone provisioning regressed completed onboarding.");
    // A free trial number needs the owner's mobile, verified by text, from the
    // number's country, and a mobile backs one trial. The carrier's lookup and
    // the text are fakes; nothing reaches Twilio or Telnyx.
    for (const owner of trialOwners) {
      await auth.db.insert(users).values({ id: owner.userId, email: `${owner.userId}@example.test`, normalizedEmail: `${owner.userId}@example.test`, emailVerified: true });
      await withBusinessTransaction(worker.db, { businessId: owner.businessId, actorType: "worker" }, async (tx) => { await tx.insert(businesses).values({ id: owner.businessId, slug: `trial-${owner.businessId}`, name: "Trial certification", timezone: "America/Toronto", businessType: "test", onboardingStage: "phone_number", deploymentMode: "cloud" }); await tx.insert(businessMemberships).values({ businessId: owner.businessId, userId: owner.userId, role: "business_owner", status: "active" }); });
    }
    const [trialOwner, secondTrialOwner] = trialOwners;
    // A mobile no earlier run used: a phone that backed a trial stays marked after its workspace goes.
    const trialMobile = `+1416556${String(randomUUID().replace(/\D/g, "").padEnd(4, "0")).slice(0, 4)}`;
    const lineTypes: Record<string, string> = { "+14165550162": "nonFixedVoip", "+14165550163": "landline" };
    const fakeVerify: OnboardingPhoneVerifyProvider = { lookupLineType: async (phone) => lineTypes[phone] ?? "mobile", sendCode: async () => ({ sid: "VE_certification" }), checkCode: async () => "approved" };
    const trialInventory = { listAvailablePhoneNumbers: async (selection: { countryCode: string }) => [{ phoneE164: "+14165550188", countryCode: selection.countryCode, capabilities: { sms: true, voice: true } }] };
    const verifyTrialPhone = async (owner: { userId: string; businessId: string }, phoneE164: string, countryCode = "CA") => {
      const { attemptId } = await startOnboardingPhoneVerification({ db: app.db }, { ...owner, phoneE164, countryCode }, fakeVerify);
      return await checkOnboardingPhoneVerificationCode({ db: app.db }, { ...owner, attemptId, code: "123456" }, fakeVerify);
    };
    const previousHostFreeTrials = process.env.HOST_FREE_NUMBER_TRIALS_ENABLED;
    delete process.env.HOST_FREE_NUMBER_TRIALS_ENABLED;
    try {
      assert(await refusalCode(searchBusinessNumberInventory({ db: app.db }, { ...trialOwner, browserTimezone, claimTokenSecret: secret }, trialInventory)) === "trial_not_available", "A free trial search succeeded with HOST_FREE_NUMBER_TRIALS_ENABLED unset.");
      process.env.HOST_FREE_NUMBER_TRIALS_ENABLED = "true";
      assert(await refusalCode(searchBusinessNumberInventory({ db: app.db }, { ...trialOwner, browserTimezone, claimTokenSecret: secret }, trialInventory)) === "phone_verification_required", "A free trial search ran without a verified mobile.");
      assert(await refusalCode(verifyTrialPhone(trialOwner, "+14165550162")) === "phone_voip_refused", "The phone step texted an internet phone number.");
      assert(await refusalCode(verifyTrialPhone(trialOwner, "+14165550163")) === "phone_not_mobile", "The phone step texted a landline.");
      assert(await refusalCode(verifyTrialPhone(trialOwner, "+12125550161", "US")) === "phone_country_mismatch", "The phone step texted a mobile from another country than the account's numbers.");
      assert((await verifyTrialPhone(trialOwner, trialMobile)).approved, "The phone step didn't verify a Canadian mobile.");
      const trialOffers = await searchBusinessNumberInventory({ db: app.db }, { ...trialOwner, browserTimezone, claimTokenSecret: secret }, trialInventory);
      assert(trialOffers.trial && trialOffers.market.countryCode === "CA", "A verified mobile didn't get a trial number in its country.");
      await reserveOnboardingNumberClaim({ db: app.db }, { ...trialOwner, browserTimezone, claimToken: trialOffers.numbers[0]!.claimToken, claimTokenSecret: secret, idempotencyKey: "certification-trial" });
      assert(await refusalCode(verifyTrialPhone(secondTrialOwner, trialMobile)) === "trial_phone_used", "A mobile that backed a trial was texted for a second one.");
    } finally {
      if (previousHostFreeTrials === undefined) delete process.env.HOST_FREE_NUMBER_TRIALS_ENABLED;
      else process.env.HOST_FREE_NUMBER_TRIALS_ENABLED = previousHostFreeTrials;
    }
    console.log(JSON.stringify({ noPersonalPhoneRequired: true, trialPhoneRequired: true, trialVoipRefused: true, trialLandlineRefused: true, trialPhoneCountryEnforced: true, trialPhoneOncePerMobile: true, browserCountryMarket: true, otherCountryRefused: true, missingTimezoneRefused: true, unsupportedCountryDenied: true, signedOfferIssued: true, claimIdempotent: true, numberProvisioned: true, replacementIdempotent: true, replacementActivatedBeforeRetirement: true, replacementEntitlementConsumed: true, retirementWindowScheduled: true, providerSidSafeReclaim: true, completedOnboardingRevisit: true, revisitPurchaseQuotaPreserved: true, concurrentClaimDenied: true, completedProgressPreserved: true }));
  } finally {
    for (const id of [businessId, foreignBusinessId, ...trialOwners.map((owner) => owner.businessId)]) await withBusinessTransaction(worker.db, { businessId: id, actorType: "worker" }, async (tx) => await tx.delete(businesses).where(eq(businesses.id, id))).catch(() => undefined);
    for (const id of [userId, ...trialOwners.map((owner) => owner.userId)]) await auth.db.delete(users).where(eq(users.id, id)).catch(() => undefined); await Promise.all([auth.pool.end(), app.pool.end(), worker.pool.end()]);
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
