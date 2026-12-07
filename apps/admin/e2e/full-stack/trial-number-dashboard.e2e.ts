import { expect, test, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { agents, phoneNumbers } from "@lobbystack/db";
import dashboard from "../../public/locales/en/dashboard.json" with { type: "json" };
import nav from "../../public/locales/en/nav.json" with { type: "json" };
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };
import settings from "../../public/locales/en/settings.json" with { type: "json" };

import { isolateAuthRateLimit } from "../fixtures/email-verification";
import { migrator, removeFixtures, signUp, type Migrator } from "../fixtures/full-stack";
import { TWILIO_VERIFY_CODE } from "../fixtures/full-stack-environment";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// A direct owner claims the free trial number in onboarding and stays on
// Free. Home, the agent's Channels page and its Phone page all show that
// number as the business's own, and none offers another one.

const prefix = "trial-number-dashboard";
let database: Migrator;
let thirdParties: ThirdParties;

test.use({ timezoneId: "America/Toronto" });

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

test("the number claimed in onboarding on Free shows as the business's number on Home and the agent's pages", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email } = await signUp(page, testInfo, prefix);
    emails.push(email);
    const ip = await isolateAuthRateLimit(page, email, testInfo);
    await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": "CA" });

    await page.getByLabel(onboarding.businessName.label).fill(`Trial line ${randomUUID().slice(0, 6)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    const { businessId } = await (await created).json() as { businessId: string };
    businessIds.push(businessId);
    await page.getByRole("button", { name: onboarding.website.skip }).click();
    await expect(page).toHaveURL("/onboarding/language");
    await page.getByRole("button", { name: onboarding.language.continue }).click();

    await expect(page).toHaveURL("/onboarding/number");
    await page.getByLabel(settings.phoneNumber.trialPhone.fields.mobileNumber).fill(`416555${String(1000 + Math.floor(Math.random() * 9000))}`);
    await page.getByRole("button", { name: settings.phoneNumber.trialPhone.sendCode }).click();
    await page.getByRole("textbox", { name: settings.phoneNumber.trialPhone.code.label }).fill(TWILIO_VERIFY_CODE);
    const offer = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: onboarding.number.select }) }).first();
    await expect(offer).toBeVisible();
    await offer.getByRole("button", { name: onboarding.number.select }).click();
    await expect(page).toHaveURL("/onboarding/attribution", { timeout: 120_000 });
    const [line] = await database.db.select({ e164: phoneNumbers.e164 }).from(phoneNumbers).where(eq(phoneNumbers.businessId, businessId));
    // However the page formats it: the national digits in order.
    const claimed = new RegExp(line!.e164.slice(-10).split("").join("\\D*"));
    await page.getByRole("button", { name: onboarding.attribution.options.other }).click();
    await page.getByRole("button", { name: onboarding.attribution.continue }).click();
    await page.getByRole("button", { name: onboarding.meet.finish }).click();
    await expect(page).toHaveURL("/onboarding/plan");
    await page.getByRole("button", { name: onboarding.plan.trial.start }).click();
    await expect(page).toHaveURL("/");

    // Home's Getting started is the list for a business with a number: no step asks for one, and calling it comes first.
    await expect(page.getByRole("heading", { name: dashboard.setupGuide.title })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.callNumber) })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.phoneNumber) })).toHaveCount(0);

    const [agent] = await database.db.select({ id: agents.id }).from(agents).where(and(eq(agents.businessId, businessId), eq(agents.isDefault, true)));
    const main = page.locator("#dashboard-main-content");
    await page.goto(`/agents/${agent!.id}/channels`);
    await expect(main.getByText(claimed)).toBeVisible();
    await expect(main.getByRole("button", { name: nav.channels.manage })).toBeVisible();
    await expect(main.getByText(nav.channels.noNumber)).toHaveCount(0);

    // The Phone page shows the same number, and offers the plans to keep it, not another trial or a number on a paid plan.
    await main.getByRole("button", { name: nav.channels.manage }).click();
    await expect(page).toHaveURL(`/agents/${agent!.id}/channels/phone`);
    await expect(main.getByText(claimed)).toBeVisible();
    await expect(main.getByRole("button", { name: settings.phoneNumber.requiresPaidPlan.upgradeCta })).toBeVisible();
    await expect(main.getByText(settings.phoneNumber.requiresPaidPlan.description)).toHaveCount(0);
    await expect(main.getByText(settings.phoneNumber.freeTrial.description)).toHaveCount(0);
    await expect(main.getByRole("button", { name: settings.phoneNumber.freeTrial.cta })).toHaveCount(0);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
