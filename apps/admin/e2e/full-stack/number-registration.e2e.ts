import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";
import { and, eq, like } from "drizzle-orm";

import { billingAccounts, businesses, businessNumberCharges, numberRegistrations, numberTrials, phoneNumbers } from "@lobbystack/db";

import settingsFrench from "../../public/locales/fr/settings.json" with { type: "json" };

import { migrator, removeFixtures, setPlan, signUpOwner, twilioSignature, type Migrator } from "../fixtures/full-stack";
import { TWILIO_VERIFY_CODE } from "../fixtures/full-stack-environment";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// A French owner on Starter submits what Twilio asks for a French local
// number: the fields, the address, and a utility bill. The admin builds the
// bundle at a fake Twilio and submits it, keeping only Twilio's IDs. The spec
// approves the bundle at the fake and sends Twilio's signed status webhook;
// the worker reads the bundle, picks a Paris number and buys it under the
// business's own bundle and address.

const prefix = "number-registration";
let thirdParties: ThirdParties;
let database: Migrator;

test.use({ timezoneId: "Europe/Paris" });

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

/** The extra numbers add-on bills, as its Polar webhook would leave it: numbers here bill through it. */
async function subscribeAddOn(businessId: string): Promise<void> {
  await database.db.update(billingAccounts).set({ extraNumbersSubscriptionId: `sub_extra_${businessId}`, extraNumbersSubscriptionState: "active" }).where(eq(billingAccounts.businessId, businessId));
}

const bill = { name: "facture.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fake utility bill") };
const registration = settingsFrench.phoneNumber.registration;
// Set to a folder to keep screenshots of each screen at 390 and 1280 px, light and dark.
const screenshots = process.env.NUMBER_REGISTRATION_SCREENSHOTS_DIR;

async function capture(page: Page, name: string): Promise<void> {
  if (!screenshots) return;
  mkdirSync(screenshots, { recursive: true });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(150);
      await page.screenshot({ fullPage: true, path: join(screenshots, `${name}-${width}-${scheme}.png`) });
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
}

test("a French business sends its documents, Twilio approves them, and the worker buys its number under its own bundle", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");
    await subscribeAddOn(owner.businessId);
    const headers = { origin: new URL(baseURL!).origin, "x-browser-timezone": "Europe/Paris", "x-business-id": owner.businessId };

    const read = await page.request.get("/api/phone-numbers/registrations/requirements?countryCode=FR", { headers });
    expect(read.status(), await read.text()).toBe(200);
    const { requirements, monthlyPriceCents } = await read.json() as { requirements: { fields: Array<{ key: string }>; documents: Array<{ key: string }>; address: boolean }; monthlyPriceCents: number };
    expect(requirements.fields.map((field) => field.key)).toEqual(["business_registration_number", "first_name", "last_name"]);
    expect(requirements.documents.map((document) => document.key)).toEqual(["business_address_proof_info"]);
    expect(requirements.address).toBe(true);
    expect(monthlyPriceCents).toBe(135);

    const fields = JSON.stringify({ business_registration_number: "123456789", first_name: "Claire", last_name: "Martin" });
    const address = JSON.stringify({ street: "12 rue de la Paix", city: "Paris", postalCode: "75002" });

    // Without the bill, nothing reaches Twilio and the response names the document.
    const incomplete = await page.request.post("/api/phone-numbers/registrations?countryCode=FR", { headers, multipart: { businessName: "Boulangerie Martin", fields, address } });
    expect(incomplete.status()).toBe(400);
    expect(await incomplete.json()).toMatchObject({ code: "registration_incomplete", fields: ["business_address_proof_info"] });
    expect(thirdParties.carrier.bundles.size).toBe(0);

    const submitted = await page.request.post("/api/phone-numbers/registrations?countryCode=FR", { headers, multipart: { businessName: "Boulangerie Martin", fields, address, selection: JSON.stringify({ areaCode: "1" }), "documentType:business_address_proof_info": "utility_bill", "document:business_address_proof_info": bill } });
    expect(submitted.status(), await submitted.text()).toBe(201);
    const { id } = await submitted.json() as { id: string };
    const [bundleSid, bundle] = [...thirdParties.carrier.bundles.entries()][0]!;
    expect(bundle).toEqual({ status: "pending-review", country: "FR" });
    const [row] = await database.db.select().from(numberRegistrations).where(eq(numberRegistrations.id, id));
    expect(row).toMatchObject({ status: "in_review", carrierRegistrationId: bundleSid, monthlyPriceCents: 135 });
    expect(row!.carrierAddressId).toMatch(/^AD/);

    const listed = await page.request.get("/api/phone-numbers/registrations", { headers });
    expect((await listed.json() as { registrations: unknown[] }).registrations).toEqual([expect.objectContaining({ id, countryCode: "FR", status: "in_review" })]);

    // Twilio approves the bundle and calls the status callback.
    bundle.status = "twilio-approved";
    const callback = `${baseURL}/api/webhooks/twilio/regulatory?businessId=${owner.businessId}&registrationId=${id}`;
    const params = { BundleSid: bundleSid, Status: "twilio-approved", AccountSid: `AC${"e2e0".repeat(8)}` };
    const forged = await page.request.post(callback, { form: params, headers: { "x-twilio-signature": "forged" } });
    expect(forged.status()).toBe(401);
    const signed = await page.request.post(callback, { form: params, headers: { "x-twilio-signature": twilioSignature(callback, params) } });
    expect(signed.status(), await signed.text()).toBe(200);

    await expect.poll(async () => (await database.db.select({ e164: phoneNumbers.e164 }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, owner.businessId), like(phoneNumbers.e164, "+33%"), eq(phoneNumbers.status, "active")))).length, { timeout: 60_000 }).toBe(1);
    const purchase = thirdParties.carrier.calls.find((call) => call.path.endsWith("/IncomingPhoneNumbers.json") && call.method === "POST" && call.form.PhoneNumber?.startsWith("+33"));
    expect(purchase?.form).toMatchObject({ BundleSid: bundleSid, AddressSid: row!.carrierAddressId });
    expect((await database.db.select({ status: numberRegistrations.status }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.status).toBe("approved");
    // The number bills at Twilio's price through the add-on, though it's the business's only one.
    const [bought] = await database.db.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, owner.businessId), like(phoneNumbers.e164, "+33%")));
    expect((await database.db.select({ price: businessNumberCharges.monthlyPriceCents, atCost: businessNumberCharges.billedAtCost }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, bought!.id)))[0]).toEqual({ price: 135, atCost: true });
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a French owner sends the documents from the number step, in French, and sees them in review on the phone page", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix, { locale: "fr" });
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");
    await subscribeAddOn(owner.businessId);
    await database.db.update(businesses).set({ onboardingStage: "phone_number" }).where(eq(businesses.id, owner.businessId));

    await page.goto("/onboarding/number");
    await expect(page.getByLabel(registration.businessName, { exact: true })).toBeVisible();
    await expect(page.getByText(/1,35/)).toBeVisible();
    await capture(page, "number-step-form");
    await page.getByLabel(registration.businessName, { exact: true }).fill("Boulangerie Martin");
    await page.getByLabel(registration.fields.business_registration_number, { exact: true }).fill("123456789");
    await page.getByLabel(registration.fields.first_name, { exact: true }).fill("Claire");
    await page.getByLabel(registration.fields.last_name, { exact: true }).fill("Martin");
    await page.getByLabel(registration.address.street, { exact: true }).fill("12 rue de la Paix");
    await page.getByLabel(registration.address.postalCode, { exact: true }).fill("75002");
    await page.getByLabel(registration.address.city, { exact: true }).fill("Paris");
    await page.getByLabel(registration.file, { exact: true }).setInputFiles(bill);
    await page.getByRole("button", { name: registration.submit }).click();

    await expect(page.getByText(registration.status.in_review)).toBeVisible();
    await capture(page, "number-step-in-review");
    await page.getByRole("button", { name: registration.continue }).click();
    await expect(page).toHaveURL(/\/onboarding\/attribution/);

    await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, owner.businessId));
    await page.goto("/agents/primary/channels/phone");
    await expect(page.getByText(registration.status.in_review)).toBeVisible();
    await capture(page, "phone-page-in-review");
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a French owner on Free verifies a French mobile, sends the documents for the free trial, and gets the trial number once Twilio approves them", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "free_cloud");
    const headers = { origin: new URL(baseURL!).origin, "x-browser-timezone": "Europe/Paris", "x-business-id": owner.businessId };
    const fields = JSON.stringify({ business_registration_number: "123456789", first_name: "Claire", last_name: "Martin" });
    const address = JSON.stringify({ street: "12 rue de la Paix", city: "Paris", postalCode: "75002" });
    const send = async () => await page.request.post("/api/phone-numbers/registrations?countryCode=FR", { headers, multipart: { businessName: "Boulangerie Martin", fields, address, "documentType:business_address_proof_info": "utility_bill", "document:business_address_proof_info": bill } });
    // A trial needs a mobile verified by text first, as every free trial does, and nothing reaches Twilio without one.
    // The fake serves every test in this file, so count the bundles from here.
    const bundlesBefore = thirdParties.carrier.bundles.size;
    const refused = await send();
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "phone_not_accepted" });
    expect(thirdParties.carrier.bundles.size).toBe(bundlesBefore);
    const mobile = `+3361234${String(randomInt(1000, 10000))}`;
    const started = await page.request.post("/api/onboarding/phone-verification", { headers, data: { phoneNumber: mobile, countryCode: "FR" } });
    expect(started.status(), await started.text()).toBe(202);
    const { attemptId } = await started.json() as { attemptId: string };
    const checked = await page.request.post("/api/onboarding/phone-verification/check", { headers, data: { attemptId, code: TWILIO_VERIFY_CODE } });
    expect(await checked.json()).toMatchObject({ approved: true });
    const submitted = await send();
    expect(submitted.status(), await submitted.text()).toBe(201);
    const { id } = await submitted.json() as { id: string };
    expect((await database.db.select({ trial: numberRegistrations.trial }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]?.trial).toBe(true);

    const bundleSid = (await database.db.select({ sid: numberRegistrations.carrierRegistrationId }).from(numberRegistrations).where(eq(numberRegistrations.id, id)))[0]!.sid!;
    thirdParties.carrier.bundles.get(bundleSid)!.status = "twilio-approved";
    const callback = `${baseURL}/api/webhooks/twilio/regulatory?businessId=${owner.businessId}&registrationId=${id}`;
    const params = { BundleSid: bundleSid, Status: "twilio-approved" };
    const signed = await page.request.post(callback, { form: params, headers: { "x-twilio-signature": twilioSignature(callback, params) } });
    expect(signed.status(), await signed.text()).toBe(200);

    await expect.poll(async () => (await database.db.select({ status: numberTrials.status, verifiedPhone: numberTrials.verifiedPhone }).from(numberTrials).where(eq(numberTrials.businessId, owner.businessId)))[0], { timeout: 60_000 }).toEqual({ status: "active", verifiedPhone: mobile });
    const [number] = await database.db.select({ id: phoneNumbers.id, reason: phoneNumbers.reclaimReason }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, owner.businessId), like(phoneNumbers.e164, "+33%")));
    expect(number?.reason).toBe("trial");
    // The trial costs the business nothing until it pays.
    expect(await database.db.select({ id: businessNumberCharges.id }).from(businessNumberCharges).where(eq(businessNumberCharges.phoneNumberId, number!.id))).toEqual([]);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
