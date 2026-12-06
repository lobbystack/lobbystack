import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { businesses } from "@lobbystack/db";
import { countryCodeForTimezone, joinNumberWaitlist, neutralRefusal, numberCountries, numberRegistrationCountries, onboardingNumberTrialOutlook, publicRefusalCode, trialCountries, trialPhoneCountries, verifiedPhone } from "@lobbystack/domain";
import { jsonError } from "@/lib/api-helpers";
import { operatorRoute, reportRefusal } from "@/lib/operator-request";
import { requestBrowserTimezone } from "@/lib/browser-timezone";
import { attachTrialDevice, requestTrialDeviceHash } from "@/lib/trial-device";
import { getTelephony, numbersConfigured } from "@/lib/telephony";
import { trustedClientCountry } from "@/lib/trusted-client-ip";

export const dynamic = "force-dynamic";

// Where we sell numbers, where a free trial number is available, and the
// country the number step shows. With countryLocked, that's the account's
// first-sighted country, the only one it offers numbers in, or null when none
// can be told. A partner member setting up one of the partner's businesses picks the
// country, starting on the one the business's time zone points to.
// A free trial needs a verified email and a mobile verified by text from the
// number's country, so verifyPhone puts the phone form ahead of the search. A
// live plan or a used trial goes to the number step, which shows the plans
// instead. The claim keeps enforcing every number rule itself.
export const GET = operatorRoute(async ({ request, userId, businessId, transaction, domain }) => {
  const { business, verified } = await transaction(async (tx) => ({
    business: (await tx.select({ timezone: businesses.timezone, deploymentMode: businesses.deploymentMode, partnerId: businesses.partnerId }).from(businesses).where(eq(businesses.id, businessId)).limit(1))[0],
    verified: await verifiedPhone(tx, { userId, businessId }),
  }));
  const browserTimezone = requestBrowserTimezone(request);
  const trial = await onboardingNumberTrialOutlook(domain, { userId, businessId, ipCountry: trustedClientCountry(request), browserTimezone, deviceHash: requestTrialDeviceHash(request) });
  // The step shows a refusal without its reason, which only the log and telemetry keep.
  if (publicRefusalCode(trial.refusal)) await reportRefusal(request, { userId, businessId, domain }, neutralRefusal(trial.refusal!));
  const trialRefusal = publicRefusalCode(trial.refusal) ?? (trial.refusal === "dedicated_number_requires_paid_plan" ? "number_trial_unavailable" : trial.refusal);
  // Numbers for a cloud business's own team come only from the workspace's first-sighted country.
  const countryLocked = !trial.partnerMember && business?.deploymentMode === "cloud";
  const suggestedCountry = countryLocked ? trial.numberCountry : countryCodeForTimezone(business?.timezone) ?? null;
  // verifiedPhone lets an owner who comes back see the phone they already verified.
  // trialPhoneRequired: the host's free trial needs this owner's mobile first, so the number step asks for it before the search. A partner's business verifies on its own phone step.
  // numberRequired: a direct cloud owner goes on without a number only where we sell none, or where the browser's time zone names no country. Self-hosted keeps its skip.
  // registrationCountries: where the business sends the carrier its documents instead of picking a number.
  // trialPhoneCountries: where a free trial's mobile can come from: the trial countries and the registration countries.
  // cityCountries: the carrier names the number when it takes the order, so the picker asks for a city, not a number.
  // The number step's first read gives the browser its device cookie, which the search and the claim read.
  const countries = numberCountries();
  const cityCountries = numbersConfigured() ? countries.filter((country) => getTelephony().assignedNumbers.assignsOnOrder(country)) : [];
  return attachTrialDevice(request, NextResponse.json({ countries, cityCountries, trialCountries: trialCountries(), trialPhoneCountries: trialPhoneCountries(), suggestedCountry, verifyPhone: trial.verificationNeeded, trialPhoneRequired: trial.verificationNeeded && !business?.partnerId && !trial.partnerMember, trialRefusal, verifiedPhone: verified?.phone ?? null, numberRequired: business?.deploymentMode === "cloud" && trial.refusal !== "number_country_unknown", countryLocked, registrationCountries: numberRegistrationCountries() }));
});

// An owner in a country without numbers asks to hear when numbers arrive there.
export const POST = operatorRoute(async ({ userId, businessId, body, domain }) => {
  if (typeof body.countryCode !== "string") return jsonError("countryCode is required.", 400);
  await joinNumberWaitlist(domain, { userId, businessId, countryCode: body.countryCode });
  return NextResponse.json({ joined: true });
});
