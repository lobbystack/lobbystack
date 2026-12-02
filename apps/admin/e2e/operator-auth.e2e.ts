import { respectingAuthRateLimit } from "./fixtures/auth-rate-limit";
import { completeSignupEmailVerification, isolateAuthRateLimit } from "./fixtures/email-verification";
import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { sql } from "drizzle-orm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createDatabaseClient } from "@lobbystack/db";

const password = "Replacement-E2E-Password-123!";
const prefix = "replacement-e2e";

async function cleanupFixtures(): Promise<void> {
  const databaseUrl = process.env.REPLACEMENT_E2E_DATABASE_URL;
  if (databaseUrl) {
    const database = createDatabaseClient("lobbystack_migrator", { DATABASE_URL: databaseUrl });
    try {
      await database.db.execute(sql`delete from public.businesses where slug like ${`${prefix}-%`}`);
      await database.db.execute(sql`delete from public.outbox_messages where aggregate_id in (select id from public.users where email like ${`${prefix}-%@example.invalid`})`);
      await database.db.execute(sql`delete from public.verifications where identifier like ${`email-verification-otp-${prefix}-%@example.invalid`}`);
      await database.db.execute(sql`delete from public.users where email like ${`${prefix}-%@example.invalid`}`);
    } finally {
      await database.pool.end();
    }
    return;
  }
  if (!process.env.CI) {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const cleanup = spawnSync("docker", [
      "compose",
      "--env-file",
      `${root}/.env.example`,
      "-f",
      `${root}/docker-compose.yml`,
      "exec",
      "-T",
      "postgres",
      "psql",
      "--username",
      "postgres",
      "--dbname",
      "lobbystack",
      "--set",
      "ON_ERROR_STOP=1",
      "--command",
      "DELETE FROM public.businesses WHERE slug LIKE 'replacement-e2e-%'; DELETE FROM public.outbox_messages WHERE aggregate_id IN (SELECT id FROM public.users WHERE email LIKE 'replacement-e2e-%@example.invalid'); DELETE FROM public.verifications WHERE identifier LIKE 'email-verification-otp-replacement-e2e-%@example.invalid'; DELETE FROM public.users WHERE email LIKE 'replacement-e2e-%@example.invalid';",
    ], { cwd: root, encoding: "utf8" });
    if (cleanup.status !== 0) throw new Error(cleanup.stderr || cleanup.stdout || "Compose fixture cleanup failed.");
    return;
  }
  throw new Error("REPLACEMENT_E2E_DATABASE_URL is required for fixture cleanup.");
}

async function signUp(page: Page, identity: string, testInfo: TestInfo, locale = "en"): Promise<void> {
  const email = `${prefix}-${identity}@example.invalid`;
  await isolateAuthRateLimit(page, email, testInfo);
  await page.goto(`/${locale}/signup`);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  if (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY) {
    await expect.poll(() => page.evaluate(() => {
      const challenge = (window as unknown as { turnstile?: { getResponse?: () => string } }).turnstile;
      try { return Boolean(challenge?.getResponse?.()); } catch { return false; }
    }), { timeout: 20_000, message: "Wait for the configured Turnstile test challenge before signup." }).toBe(true);
  }
  const response = await respectingAuthRateLimit(async () => {
    const submitted = page.waitForResponse(response => response.url().endsWith("/api/auth/sign-up/email") && response.request().method() === "POST");
    await page.locator('button[type="submit"]').click();
    return await submitted;
  });
  expect(response.ok()).toBe(true);
  await completeSignupEmailVerification(page, email, password);
  await expect(page).toHaveURL(/\/onboarding\/business$/);
}

async function readOnboardingState(identity: string): Promise<{ businessId: string | null; stage: string | null }> {
  const databaseUrl = process.env.REPLACEMENT_E2E_DATABASE_URL;
  if (!databaseUrl) throw new Error("REPLACEMENT_E2E_DATABASE_URL is required.");
  const database = createDatabaseClient("lobbystack_migrator", { DATABASE_URL: databaseUrl });
  try {
    const result = await database.db.execute<{ business_id: string | null; onboarding_stage: string | null }>(sql`
      select u.active_business_id as business_id, b.onboarding_stage
      from public.users u
      left join public.businesses b on b.id = u.active_business_id
      where u.email = ${`${prefix}-${identity}@example.invalid`}
      limit 1
    `);
    const row = result.rows[0];
    return { businessId: row?.business_id ?? null, stage: row?.onboarding_stage ?? null };
  } finally {
    await database.pool.end();
  }
}

async function createWorkspace(page: Page, identity: string): Promise<string> {
  await page.goto("/onboarding/business");
  await page.getByLabel("Business name").fill(`Replacement E2E ${identity}`);
  const createResponsePromise = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const createResponse = await createResponsePromise;
  expect(createResponse.ok(), await createResponse.text()).toBe(true);
  await expect.poll(async () => await readOnboardingState(identity)).toEqual({ businessId: expect.any(String), stage: "website" });
  const continueSetup = page.getByRole("button", { name: "Continue setup" });
  await page.waitForTimeout(500);
  if (await continueSetup.isVisible()) await continueSetup.click();
  if (!page.url().endsWith("/onboarding/website")) await page.goto("/onboarding/website");
  await expect(page).toHaveURL("/onboarding/website");
  await expect(page.getByRole("button", { name: "I don't have a website" })).toBeVisible();
  await page.goto("/onboarding/attribution");
  await expect(page).toHaveURL("/onboarding/website");
  await page.reload();
  await expect(page.getByRole("button", { name: "I don't have a website" })).toBeVisible();
  const result = await page.evaluate(async () => {
    const response = await fetch("/api/businesses", { credentials: "include" });
    return await response.json() as { businesses: Array<{ businessId: string; active: boolean }> };
  });
  const workspace = result.businesses.find((business) => business.active) ?? result.businesses[0];
  if (!workspace) throw new Error("Created workspace was not returned by the API.");
  return workspace.businessId;
}

async function completeOnboardingBySkippingOptionalInputs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "I don't have a website" }).click();
  await expect(page).toHaveURL("/onboarding/language");
  // Onboarding goes forward only: Back lands on the current step.
  await page.goBack();
  await expect(page).toHaveURL("/onboarding/language");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL("/onboarding/number");
  // The browser is in France (test.use below), where we sell no numbers, so the step names it and offers the way on.
  await expect(page.getByText("France", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue without a number" }).click();
  await expect(page).toHaveURL("/onboarding/attribution");
  await page.getByRole("button", { name: "Other", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL("/onboarding/meet");
  await page.getByRole("button", { name: "Go to dashboard" }).click();
  await expect(page).toHaveURL("/");
}

async function close(context: BrowserContext): Promise<void> {
  await context.close().catch(() => undefined);
}

// Numbers come only from the country of the browser's time zone; this owner browses from France, where we sell none.
test.use({ timezoneId: "Europe/Paris" });

test.beforeAll(cleanupFixtures);
test.afterAll(cleanupFixtures);

test("operator authentication, workspace access, isolation, and revocation", async ({ browser, page }, testInfo) => {
  test.setTimeout(240_000);
  await page.goto("/");
  await expect(page).toHaveURL(/\/en\/login$/);

  await signUp(page, "owner-a", testInfo);
  const ownBusinessId = await createWorkspace(page, "owner-a");
  await completeOnboardingBySkippingOptionalInputs(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Replacement E2E owner-a/ })).toBeVisible();

  // Old agent links open the default agent's pages, and Settings opens the first workspace page.
  await page.goto("/agent/integrations");
  await expect(page).toHaveURL(/^[^?]*\/agents\/[0-9a-f-]{36}\/channels$/);
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/workspace\/team$/);
  await page.goto("/appointments?view=list");
  await expect(page.getByRole("heading", { name: "Appointments", exact: true })).toBeVisible();
  await expect(page.getByText("No upcoming appointments.")).toBeVisible();
  await page.goto("/demos");
  await expect(page.getByRole("heading", { name: "Prospect demos", exact: true })).toBeVisible();
  await expect(page.getByText("Prepare a demo", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create demo", exact: true })).toBeVisible();

  await page.getByRole("button", { name: `${prefix}-owner-a@example.invalid` }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/en\/login$/);
  await page.getByLabel("Email").fill(`${prefix}-owner-a@example.invalid`);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("/");

  const foreignContext = await browser.newContext();
  try {
    const foreignPage = await foreignContext.newPage();
    await signUp(foreignPage, "owner-b", testInfo);
    const foreignBusinessId = await createWorkspace(foreignPage, "owner-b");

    const isolation = await page.evaluate(async ({ own, foreign }) => {
      const [ownResponse, foreignResponse] = await Promise.all([
        fetch(`/api/dashboard?businessId=${encodeURIComponent(own)}`, { credentials: "include" }),
        fetch(`/api/dashboard?businessId=${encodeURIComponent(foreign)}`, { credentials: "include" }),
      ]);
      return { own: ownResponse.status, foreign: foreignResponse.status };
    }, { own: ownBusinessId, foreign: foreignBusinessId });
    expect(isolation).toEqual({ own: 200, foreign: 403 });
  } finally {
    await close(foreignContext);
  }

  await page.getByRole("button", { name: `${prefix}-owner-a@example.invalid` }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/en\/login$/);
  const revokedStatus = await page.evaluate(async () => (await fetch("/api/businesses", { credentials: "include" })).status);
  expect(revokedStatus).toBe(401);
});


test("French signup retains the chosen locale through onboarding and reload", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => localStorage.setItem("lobbystack.locale", "fr"));
  // A localized URL keeps its language over a stored one, so the French signup starts on /fr.
  await signUp(page, "french-owner", testInfo, "fr");
  expect(await page.evaluate(async () => (await (await fetch("/api/preferences/locale")).json()).locale)).toBe("fr");
  await page.reload();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lobbystack.locale"))).toBe("fr");
  await expect(page.locator('button[type="submit"]')).toHaveText("Continuer");
});
