import { expect, test, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { businesses, numberTrials, phoneNumbers } from "@lobbystack/db";
import dashboard from "../../public/locales/en/dashboard.json" with { type: "json" };
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };

import { isolateAuthRateLimit } from "../fixtures/email-verification";
import { migrator, removeFixtures, setPlan, signUp, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// Paid-first direct onboarding: Free owners walk through Meet your agent and
// the Go Live paywall, continuing free with website chat only and no phone
// number or trial. Paid owners claim a dedicated Canadian number directly on
// /onboarding/number with no SMS verification and land on Home.

const prefix = "onboarding-trial";
let database: Migrator;
let thirdParties: ThirdParties;

// The browser is in Canada too: numbers come only from the country of its time zone.
test.use({ timezoneId: "America/Toronto" });

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

test("a free direct owner meets their agent, continues free without a phone number, and gets no trial row", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email } = await signUp(page, testInfo, prefix);
    emails.push(email);
    const ip = await isolateAuthRateLimit(page, email, testInfo);
    await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": "CA" });

    await page.getByLabel(onboarding.businessName.label).fill(`Free clinic ${randomUUID().slice(0, 6)}`);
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
    await expect(page.getByRole("button", { name: onboarding.plan.subscribe })).toHaveCount(2);
    await expect(page.getByRole("button", { name: onboarding.plan.trial.start })).toHaveCount(0);
    await page.getByRole("button", { name: onboarding.plan.goLive.continueFree }).click();
    await expect(page).toHaveURL("/");

    expect(await database.db.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    expect(await database.db.select({ id: phoneNumbers.id }).from(phoneNumbers).where(eq(phoneNumbers.businessId, businessId))).toEqual([]);
    await expect(page.getByRole("heading", { name: dashboard.setupGuide.title })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.phoneNumber) })).toBeVisible();
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a paid direct owner claims a Canadian number without SMS verification and lands on Home", async ({ page }, testInfo: TestInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const { email } = await signUp(page, testInfo, prefix);
    emails.push(email);
    const ip = await isolateAuthRateLimit(page, email, testInfo);
    await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": "CA" });

    await page.getByLabel(onboarding.businessName.label).fill(`Paid clinic ${randomUUID().slice(0, 6)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    const { businessId } = await (await created).json() as { businessId: string };
    businessIds.push(businessId);

    await setPlan(database, businessId, "starter");
    await database.db.update(businesses).set({ onboardingStage: "phone_number" }).where(eq(businesses.id, businessId));
    await page.goto("/onboarding/number");

    await expect(page.getByRole("heading", { name: onboarding.number.title })).toBeVisible();
    await expect(page.getByRole("heading", { name: onboarding.verifyPhone.title })).toHaveCount(0);
    const firstNumber = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: onboarding.number.select }) }).first();
    await expect(firstNumber).toBeVisible();
    await firstNumber.getByRole("button", { name: onboarding.number.select }).click();
    await expect(page).toHaveURL("/", { timeout: 120_000 });

    expect(await database.db.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    const [number] = await database.db.select({ status: phoneNumbers.status }).from(phoneNumbers).where(eq(phoneNumbers.businessId, businessId));
    expect(number?.status).toBe("active");

    await expect(page.getByRole("heading", { name: dashboard.setupGuide.title })).toBeVisible();
    for (const step of [dashboard.setupGuide.steps.callNumber, dashboard.setupGuide.steps.forwardFromCurrent, dashboard.setupGuide.steps.website, dashboard.setupGuide.steps.sources]) {
      await expect(page.getByRole("button", { name: new RegExp(step) })).toBeVisible();
    }
    await page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.forwardFromCurrent) }).click();
    await page.getByRole("button", { name: dashboard.setupGuide.stepActions.forwardCalls }).click();
    await page.getByRole("dialog").getByRole("button", { name: dashboard.forwarding.itWorks }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(async () => Boolean((await database.db.select({ confirmedAt: phoneNumbers.forwardingConfirmedAt }).from(phoneNumbers).where(eq(phoneNumbers.businessId, businessId)))[0]?.confirmedAt)).toBe(true);
    await page.getByRole("button", { name: new RegExp(dashboard.setupGuide.steps.forwardFromCurrent) }).click();
    await expect(page.getByText(dashboard.setupGuide.forwardingWorks)).toBeVisible();
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
