import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { businesses } from "@lobbystack/db";
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };
import settings from "../../public/locales/en/settings.json" with { type: "json" };

import { isolateAuthRateLimit } from "../fixtures/email-verification";
import { migrator, removeFixtures, signUp, type Migrator } from "../fixtures/full-stack";
import { TWILIO_VERIFY_CODE } from "../fixtures/full-stack-environment";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// The number step lists only the countries this deployment sells numbers in,
// and for a direct owner only the workspace's own one. This deployment sells
// numbers in the US, Canada and Puerto Rico, and France registers with the
// carrier (NUMBER_REGISTRATION_COUNTRIES). The skip leaves on the first click,
// even after a refused search.

const prefix = "onboarding-number-step";
let database: Migrator;
let thirdParties: ThirdParties;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

type Cleanup = { emails: string[]; businessIds: string[] };

/** Signs up an owner on a network in `country` and walks them to the number step. */
async function reachNumberStep(page: Page, testInfo: TestInfo, country: string, cleanup: Cleanup): Promise<{ businessId: string; userId: string }> {
  const { email, userId } = await signUp(page, testInfo, prefix);
  cleanup.emails.push(email);
  const ip = await isolateAuthRateLimit(page, email, testInfo);
  await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": country });
  await page.getByLabel(onboarding.businessName.label).fill(`Number step ${country} ${randomUUID().slice(0, 6)}`);
  const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
  await page.getByRole("button", { name: onboarding.businessName.continue }).click();
  const { businessId } = await (await created).json() as { businessId: string };
  cleanup.businessIds.push(businessId);
  await page.getByRole("button", { name: onboarding.website.skip }).click();
  await expect(page).toHaveURL("/onboarding/language");
  await page.getByRole("button", { name: onboarding.language.continue }).click();
  await expect(page).toHaveURL("/onboarding/number");
  return { businessId, userId };
}

/** Verifies a mobile through the Twilio Verify and Lookup fakes. */
async function verifyMobile(page: Page, nationalNumber: string): Promise<void> {
  await page.getByLabel(settings.phoneNumber.trialPhone.fields.mobileNumber).fill(nationalNumber);
  await page.getByRole("button", { name: settings.phoneNumber.trialPhone.sendCode }).click();
  await page.getByRole("textbox", { name: settings.phoneNumber.trialPhone.code.label }).fill(TWILIO_VERIFY_CODE);
}

const digits = () => String(1000 + Math.floor(Math.random() * 9000));

test.describe("an owner in Canada", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("sees Canada as the only country, even when the first search fails", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const cleanup: Cleanup = { emails: [], businessIds: [] };
    try {
      const { businessId } = await reachNumberStep(page, testInfo, "CA", cleanup);
      // The mobile form offers only the workspace's country.
      await expect(page.getByRole("combobox", { name: settings.phoneNumber.trialPhone.fields.country })).toContainText("+1");
      await verifyMobile(page, `416555${digits()}`);
      await expect(page.getByRole("button", { name: onboarding.number.select }).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText("CA", { exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: onboarding.number.countryLabel })).toHaveCount(0);
      const listed = await page.evaluate(async (id) => (await (await fetch(`/api/phone-numbers?businessId=${encodeURIComponent(id)}`)).json() as { numberCountries: string[] }).numberCountries, businessId);
      expect(listed).toEqual(["CA"]);

      // A first search that fails still offers no other country.
      await page.route("**/api/onboarding/phone-numbers/suggestion**", (route) => route.fulfill({ status: 503, json: { error: "Unavailable." } }));
      await page.reload();
      await expect(page.getByText(onboarding.number.loadFailed)).toBeVisible();
      await expect(page.getByText("CA", { exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: onboarding.number.countryLabel })).toHaveCount(0);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await removeFixtures(database, cleanup);
    }
  });

  test("back from Home, leaves the number step on the first click after a refused search", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const cleanup: Cleanup = { emails: [], businessIds: [] };
    try {
      const { businessId, userId } = await reachNumberStep(page, testInfo, "CA", cleanup);
      await verifyMobile(page, `416555${digits()}`);
      await expect(page.getByRole("button", { name: onboarding.number.select }).first()).toBeVisible({ timeout: 30_000 });
      // The owner finished onboarding, as one opening the number step from Home has.
      await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, businessId));
      await page.reload();
      await expect(page.getByRole("button", { name: onboarding.number.select }).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: onboarding.number.skipLater })).toBeVisible();

      // The trial goes to another number meanwhile, so the next search is refused.
      await database.db.execute(sql`insert into public.number_trials (business_id, user_id, verified_phone, status) values (${businessId}, ${userId}, '+14165550199', 'reserved')`);
      await page.getByRole("button", { name: onboarding.number.search }).click();
      await expect(page.getByText(onboarding.number.planRequired)).toBeVisible();
      const skipped = page.waitForResponse((response) => response.url().includes("/api/onboarding/phone-numbers/skip"));
      await page.getByRole("button", { name: onboarding.number.skipLater }).click();
      expect((await skipped).ok()).toBe(true);
      await expect(page).toHaveURL("/");
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});

test.describe("an owner in France", () => {
  test.use({ timezoneId: "Europe/Paris" });

  test("verifies a French mobile before sending the business's documents", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const cleanup: Cleanup = { emails: [], businessIds: [] };
    try {
      await reachNumberStep(page, testInfo, "FR", cleanup);
      const country = page.getByRole("combobox", { name: settings.phoneNumber.trialPhone.fields.country });
      await expect(country).toContainText("+33");
      await country.click();
      await expect(page.getByRole("option")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await verifyMobile(page, `61234${digits()}`);
      await expect(page.getByLabel(settings.phoneNumber.registration.businessName)).toBeVisible({ timeout: 30_000 });
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});
