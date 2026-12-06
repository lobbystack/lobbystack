import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { numberTrials, onboardingNumberClaimEvents } from "@lobbystack/db";
import auth from "../../public/locales/en/auth.json" with { type: "json" };
import onboarding from "../../public/locales/en/onboarding.json" with { type: "json" };

import { isolateAuthRateLimit } from "../fixtures/email-verification";
import { migrator, removeFixtures, signUp, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// The number step reads Cloudflare's country, which playwright.config.ts has
// the server trust, and the browser's time zone. The account's first-sighted
// time zone country is the only one it offers numbers in. Someone on a network
// in a country without trial numbers sees the plans before any search, and a
// search from a time zone in another country is refused. Someone whose time
// zone is in a country without numbers sees that country named, with the way
// on without a number, whatever country the network says. A browser in a
// blocked country can't sign up. Someone on a sanctioned network sees that
// numbers aren't available there, with no plans and no way on, and the server
// refuses the skip the page doesn't offer.

const prefix = "onboarding-number-country";
let database: Migrator;
let thirdParties: ThirdParties;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

/** Signs up an owner browsing from `country` and walks them to the number step. Resolves to the business's id. */
async function reachNumberStep(page: Page, testInfo: TestInfo, country: string, cleanup: { emails: string[]; businessIds: string[] }): Promise<string> {
  const { email } = await signUp(page, testInfo, prefix);
  cleanup.emails.push(email);
  const ip = await isolateAuthRateLimit(page, email, testInfo);
  await page.setExtraHTTPHeaders({ "x-real-ip": ip, "cf-ipcountry": country });

  await page.getByLabel(onboarding.businessName.label).fill(`Country ${country} ${randomUUID().slice(0, 6)}`);
  const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
  await page.getByRole("button", { name: onboarding.businessName.continue }).click();
  const { businessId } = await (await created).json() as { businessId: string };
  cleanup.businessIds.push(businessId);

  await page.getByRole("button", { name: onboarding.website.skip }).click();
  await expect(page).toHaveURL("/onboarding/language");
  await page.getByRole("button", { name: onboarding.language.continue }).click();
  await expect(page).toHaveURL("/onboarding/number");
  return businessId;
}

test.describe("a browser in Canada", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("on a network in a country without trial numbers, sees the plans on the number step", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const cleanup = { emails: [] as string[], businessIds: [] as string[] };
    try {
      const businessId = await reachNumberStep(page, testInfo, "BD", cleanup);
      await expect(page.getByText(onboarding.number.planRequired)).toBeVisible();
      await expect(page.getByRole("button", { name: onboarding.plan.subscribe }).first()).toBeVisible();
      await expect(page.getByRole("button", { name: onboarding.number.select })).toHaveCount(0);
      expect(await database.db.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});

test.describe("an account first seen in Canada", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("gets no number once its browser's time zone moves to another country", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const cleanup = { emails: [] as string[], businessIds: [] as string[] };
    try {
      const businessId = await reachNumberStep(page, testInfo, "US", cleanup);
      const searched = await page.evaluate(async (id) => {
        const response = await fetch(`/api/onboarding/phone-numbers/search?businessId=${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json", "x-browser-timezone": "America/New_York" }, body: JSON.stringify({ selection: { countryCode: "US", kind: "local" } }) });
        return { status: response.status, body: await response.json() as unknown };
      }, businessId);
      // The refusal never says why.
      expect(searched).toEqual({ status: 403, body: { error: "Phone numbers aren't available.", code: "number_country_unavailable" } });
      expect(await database.db.select({ id: numberTrials.id }).from(numberTrials).where(eq(numberTrials.businessId, businessId))).toEqual([]);
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});

test.describe("a browser in Croatia on a US network", () => {
  test.use({ timezoneId: "Europe/Zagreb" });

  test("sees Croatia named with the way on without a number, and the server offers no number", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const cleanup = { emails: [] as string[], businessIds: [] as string[] };
    try {
      const businessId = await reachNumberStep(page, testInfo, "US", cleanup);
      await expect(page.getByText("Croatia", { exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: onboarding.number.country.label })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.country.back })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.select })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.country.continue })).toBeVisible();

      // A search sent anyway, asking for US numbers, is refused: for this browser's country, and for one with no time zone.
      const searched = await page.evaluate(async (id) => {
        const search = async (headers: Record<string, string>) => {
          const response = await fetch(`/api/onboarding/phone-numbers/search?businessId=${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ selection: { countryCode: "US", kind: "local" } }) });
          return { status: response.status, code: (await response.json() as { code?: string }).code };
        };
        return [await search({ "x-browser-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone }), await search({})];
      }, businessId);
      expect(searched).toEqual([{ status: 400, code: "unsupported_country" }, { status: 403, code: "number_country_unavailable" }]);

      await page.getByRole("button", { name: onboarding.number.country.continue }).click();
      await expect(page).toHaveURL("/onboarding/attribution");
      expect(await database.db.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.businessId, businessId))).toEqual([]);
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});

test.describe("a browser in a blocked country", () => {
  test.use({ timezoneId: "Asia/Dhaka" });

  test("can't sign up", async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    const email = `${prefix}-${randomUUID()}@example.invalid`;
    await isolateAuthRateLimit(page, email, testInfo);
    await page.goto("/en/signup");
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill("Blocked-Country-Password-123!");
    const refused = page.waitForResponse((response) => response.url().endsWith("/api/auth/sign-up/email") && response.request().method() === "POST");
    await page.locator('button[type="submit"]').click();
    expect((await refused).status()).toBe(403);
    await expect(page.getByText(auth.errors.signupUnavailable)).toBeVisible();
    await expect(page).toHaveURL(/\/en\/signup/);
    expect(await database.db.execute(sql`select id from public.users where normalized_email = ${email}`).then((result) => result.rows)).toEqual([]);
  });
});

test.describe("a browser in Canada on a sanctioned network", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("an owner in a sanctioned country sees that numbers aren't available, with no plans and no way on", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const cleanup = { emails: [] as string[], businessIds: [] as string[] };
    try {
      const businessId = await reachNumberStep(page, testInfo, "IR", cleanup);
      await expect(page.getByText(onboarding.number.countryUnavailable)).toBeVisible();
      await expect(page.getByRole("button", { name: onboarding.plan.subscribe })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.select })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.skipLater })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.country.continue })).toHaveCount(0);
      await expect(page.getByRole("combobox", { name: onboarding.number.country.label })).toHaveCount(0);

      // The page offers no skip, and the server refuses one sent anyway.
      const skipped = await page.evaluate(async (id) => {
        const response = await fetch(`/api/onboarding/phone-numbers/skip?businessId=${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ countryCode: "IR" }) });
        return { status: response.status, body: await response.json() as { code?: string } };
      }, businessId);
      expect(skipped).toEqual({ status: 403, body: { error: "Phone numbers aren't available.", code: "number_country_unavailable" } });
      await page.reload();
      await expect(page).toHaveURL("/onboarding/number");
      await expect(page.getByText(onboarding.number.countryUnavailable)).toBeVisible();
      expect(await database.db.select({ id: onboardingNumberClaimEvents.id }).from(onboardingNumberClaimEvents).where(eq(onboardingNumberClaimEvents.businessId, businessId))).toEqual([]);
    } finally {
      await removeFixtures(database, cleanup);
    }
  });
});
