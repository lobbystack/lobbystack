import { expect, test, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { agents, businesses, defaultAgentIdOf, numberTrials, phoneNumbers } from "@lobbystack/db";
import dashboard from "../../public/locales/en/dashboard.json" with { type: "json" };
import nav from "../../public/locales/en/nav.json" with { type: "json" };
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };
import settings from "../../public/locales/en/settings.json" with { type: "json" };

import { isolateAuthRateLimit } from "../fixtures/email-verification";
import { migrator, removeFixtures, signUp, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// Free direct owners finish onboarding without a phone number and see the
// upgrade prompt on Channels and Phone. Existing legacy active trial rows
// continue to display their claimed number without offering another trial.

const prefix = "trial-number-dashboard";
let database: Migrator;
let thirdParties: ThirdParties;

test.use({ timezoneId: "America/Toronto" });

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

test("a free owner finishes onboarding without a number and sees the paid-plan prompt on Channels and Phone", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email } = await signUp(page, testInfo, prefix);
    emails.push(email);
    const ip = await isolateAuthRateLimit(page, email, testInfo);
    await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": "CA" });

    await page.getByLabel(onboarding.businessName.label).fill(`Free line ${randomUUID().slice(0, 6)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    const { businessId } = await (await created).json() as { businessId: string };
    businessIds.push(businessId);
    await page.getByRole("button", { name: onboarding.website.skip }).click();
    await expect(page).toHaveURL("/onboarding/language");
    await page.getByRole("button", { name: onboarding.language.continue }).click();
    await expect(page).toHaveURL("/onboarding/attribution");
    await page.getByRole("button", { name: onboarding.attribution.options.other }).click();
    await page.getByRole("button", { name: onboarding.attribution.continue }).click();
    await expect(page).toHaveURL("/onboarding/meet");
    await page.getByRole("button", { name: onboarding.meet.choosePlan }).click();
    await expect(page).toHaveURL("/onboarding/plan");
    await page.getByRole("button", { name: onboarding.plan.goLive.continueFree }).click();
    await expect(page).toHaveURL("/");

    await expect(page.getByRole("heading", { name: dashboard.setupGuide.title })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.phoneNumber) })).toBeVisible();

    const [agent] = await database.db.select({ id: agents.id }).from(agents).where(and(eq(agents.businessId, businessId), eq(agents.isDefault, true)));
    const main = page.locator("#dashboard-main-content");
    await page.goto(`/agents/${agent!.id}/channels`);
    await expect(main.getByText(nav.channels.noNumber)).toBeVisible();

    await page.goto(`/agents/${agent!.id}/channels/phone`);
    await expect(main.getByRole("button", { name: settings.phoneNumber.requiresPaidPlan.upgradeCta })).toBeVisible();
    await expect(main.getByText(settings.phoneNumber.freeTrial.description)).toHaveCount(0);
    await expect(main.getByRole("button", { name: settings.phoneNumber.freeTrial.cta })).toHaveCount(0);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a seeded legacy active trial still shows as the business's number without offering another trial", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email, userId } = await signUp(page, testInfo, prefix);
    emails.push(email);
    const ip = await isolateAuthRateLimit(page, email, testInfo);
    await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": "CA" });

    await page.getByLabel(onboarding.businessName.label).fill(`Legacy trial ${randomUUID().slice(0, 6)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    const { businessId } = await (await created).json() as { businessId: string };
    businessIds.push(businessId);

    const e164 = `+1416555${String(1000 + Math.floor(Math.random() * 9000))}`;
    const [number] = await database.db.insert(phoneNumbers).values({
      businessId,
      agentId: defaultAgentIdOf(businessId),
      e164,
      providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`,
      status: "active",
      reclaimReason: "trial",
      reclaimScheduledAt: new Date(Date.now() + 28 * 86_400_000),
    }).returning({ id: phoneNumbers.id });
    await database.db.insert(numberTrials).values({
      businessId,
      userId,
      phoneNumberId: number!.id,
      verifiedPhone: `+1416555${String(1000 + Math.floor(Math.random() * 9000))}`,
      status: "active",
      startedAt: new Date(),
      endsAt: new Date(Date.now() + 14 * 86_400_000),
    });
    await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, businessId));
    const claimed = new RegExp(e164.slice(-10).split("").join("\\D*"));

    await page.goto("/");
    await expect(page.getByRole("heading", { name: dashboard.setupGuide.title })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.callNumber) })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.phoneNumber) })).toHaveCount(0);

    const [agent] = await database.db.select({ id: agents.id }).from(agents).where(and(eq(agents.businessId, businessId), eq(agents.isDefault, true)));
    const main = page.locator("#dashboard-main-content");
    await page.goto(`/agents/${agent!.id}/channels`);
    await expect(main.getByText(claimed)).toBeVisible();
    await expect(main.getByRole("button", { name: nav.channels.manage })).toBeVisible();
    await expect(main.getByText(nav.channels.noNumber)).toHaveCount(0);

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
