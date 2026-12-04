import { expect, test } from "@playwright/test";
import { and, eq, like } from "drizzle-orm";

import { numberRegistrations, phoneNumbers } from "@lobbystack/db";

import { migrator, removeFixtures, setPlan, signUpOwner, twilioSignature, type Migrator } from "../fixtures/full-stack";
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

const bill = { name: "facture.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fake utility bill") };

test("a French business sends its documents, Twilio approves them, and the worker buys its number under its own bundle", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");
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
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
