import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { eq } from "drizzle-orm";
import { businesses, businessMemberships, contactAddresses, contacts, createDatabaseClient, users, withBusinessTransaction } from "@lobbystack/db";
import translations from "../public/locales/fr/contacts.json" with { type: "json" };

import { migrator, removeFixtures, signUp } from "./fixtures/full-stack";

test("an operator adds, sees and removes a contact's address", async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const fixtures = migrator(); const worker = createDatabaseClient("lobbystack_worker"); const auth = createDatabaseClient("lobbystack_auth"); const businessId = randomUUID();
  const context = await browser.newContext({ locale: "fr" });
  const page = await context.newPage();
  let email: string | undefined;
  try {
    const operator = await signUp(page, testInfo, "contact-address", { locale: "fr" });
    email = operator.email;
    const contactId = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => {
      await tx.insert(businesses).values({ id: businessId, slug: `contact-address-${businessId}`, name: "Adresses", timezone: "UTC", businessType: "clinic", onboardingStage: "complete" });
      await tx.insert(businessMemberships).values({ businessId, userId: operator.userId, role: "business_owner", status: "active" });
      return (await tx.insert(contacts).values({ businessId, name: "Camille Roy", phone: "+15145550188" }).returning({ id: contacts.id }))[0]!.id;
    });
    await auth.db.update(users).set({ activeBusinessId: businessId }).where(eq(users.id, operator.userId));

    await page.goto(`${baseURL}/contacts/${contactId}?tab=details`);
    const addressValue = page.locator("dt", { hasText: translations.detail.details.address }).locator("xpath=following-sibling::dd[1]");
    await expect(addressValue).toHaveText(translations.detail.details.notSet);

    await page.getByRole("button", { name: translations.table.actions.moreOptions }).click();
    await page.getByRole("menuitem", { name: translations.table.actions.editContact }).click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel(translations.edit.address.line1, { exact: true }).fill("12 rue Saint-Paul");
    await editor.getByLabel(translations.edit.address.city, { exact: true }).fill("Montréal");
    await editor.getByLabel(translations.edit.address.region, { exact: true }).fill("QC");
    await editor.getByLabel(translations.edit.address.postalCode, { exact: true }).fill("H2Y 1G6");
    await editor.getByLabel(translations.edit.address.country, { exact: true }).click();
    await page.getByRole("option", { name: "Canada", exact: true }).click();
    await editor.getByRole("button", { name: translations.edit.save, exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(addressValue).toHaveText("12 rue Saint-Paul\nMontréal, QC H2Y 1G6\nCanada", { useInnerText: true });

    const saved = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => await tx.select({ streetLines: contactAddresses.streetLines, city: contactAddresses.city, region: contactAddresses.region, postalCode: contactAddresses.postalCode, country: contactAddresses.country }).from(contactAddresses).where(eq(contactAddresses.contactId, contactId)));
    expect(saved).toEqual([{ streetLines: ["12 rue Saint-Paul"], city: "Montréal", region: "QC", postalCode: "H2Y 1G6", country: "CA" }]);

    await page.getByRole("button", { name: translations.table.actions.moreOptions }).click();
    await page.getByRole("menuitem", { name: translations.table.actions.editContact }).click();
    for (const field of [translations.edit.address.line1, translations.edit.address.city, translations.edit.address.region, translations.edit.address.postalCode]) await editor.getByLabel(field, { exact: true }).fill("");
    await editor.getByLabel(translations.edit.address.country, { exact: true }).click();
    await page.getByRole("option", { name: translations.edit.address.noCountry, exact: true }).click();
    await editor.getByRole("button", { name: translations.edit.save, exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(addressValue).toHaveText(translations.detail.details.notSet);
  } finally {
    await context.close();
    await removeFixtures(fixtures, { emails: email ? [email] : [], businessIds: [businessId] });
    await Promise.all([auth.pool.end(), worker.pool.end(), fixtures.pool.end()]);
  }
});
