import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { businesses, createDatabaseClient, websiteIngestionJobs } from "@lobbystack/db";

import nav from "../public/locales/en/nav.json" with { type: "json" };
import onboarding from "../public/locales/en/onboarding.json" with { type: "json" };

import { completeSignupEmailVerification, isolateAuthRateLimit } from "./fixtures/email-verification";

const password = "Onboarding-Path-Password-123!";
const prefix = "onboarding-path";

function migrator() {
  const databaseUrl = process.env.REPLACEMENT_E2E_DATABASE_URL;
  if (!databaseUrl) throw new Error("The disposable E2E database is required.");
  return createDatabaseClient("lobbystack_migrator", { DATABASE_URL: databaseUrl });
}

async function removeFixtures(database: ReturnType<typeof migrator>, email: string, businessId: string | undefined): Promise<void> {
  if (businessId) await database.db.execute(sql`delete from public.businesses where id = ${businessId}`);
  await database.db.execute(sql`delete from public.outbox_messages where aggregate_id in (select id from public.users where email = ${email})`);
  await database.db.execute(sql`delete from public.verifications where identifier = ${`email-verification-otp-${email}`}`);
  await database.db.execute(sql`delete from public.users where email = ${email}`);
}

async function newOwner(page: Page, testInfo: TestInfo, email: string): Promise<string> {
  await page.addInitScript(() => localStorage.setItem("lobbystack.locale", "en"));
  await isolateAuthRateLimit(page, email, testInfo);
  await page.goto("/en/signup");
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  const signedUp = page.waitForResponse((response) => response.url().endsWith("/api/auth/sign-up/email") && response.request().method() === "POST");
  await page.locator('button[type="submit"]').click();
  expect((await signedUp).ok()).toBe(true);
  await completeSignupEmailVerification(page, email, password);
  await expect(page).toHaveURL(/\/onboarding\/business$/);
  await page.getByLabel(onboarding.businessName.label).fill(`Onboarding Path ${randomUUID().slice(0, 8)}`);
  const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
  await page.getByRole("button", { name: onboarding.businessName.continue }).click();
  const { businessId } = await (await created).json() as { businessId: string };
  await expect(page).toHaveURL("/onboarding/website");
  return businessId;
}

// Numbers come only from the country of the browser's time zone. These
// owners browse from France, where we sell none, unless a test says otherwise.
test.use({ timezoneId: "Europe/Paris" });

/** Leaves the number step the way an owner in a country without numbers does: France shows as text, with the way on. */
async function leaveNumberStep(page: Page): Promise<void> {
  await expect(page).toHaveURL("/onboarding/number");
  await expect(page.getByText("France", { exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: onboarding.number.country.label })).toHaveCount(0);
  await page.getByRole("button", { name: onboarding.number.country.continue }).click();
}

/** The header's action shows in full inside the window, at desktop and phone widths. */
async function expectHeaderActionInWindow(page: Page, name: string): Promise<void> {
  const viewport = page.viewportSize();
  for (const size of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(size);
    const action = page.getByRole("button", { name });
    await expect(action).toBeVisible();
    const box = (await action.boundingBox())!;
    const windowWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(windowWidth);
    expect(await action.evaluate((button) => button.scrollWidth <= button.clientWidth)).toBe(true);
  }
  if (viewport) await page.setViewportSize(viewport);
}

test("the website path waits for the import and ends on Meet your agent", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const email = `${prefix}-${randomUUID()}@example.invalid`;
  let businessId: string | undefined;
  let secondBusinessId: string | undefined;
  try {
    businessId = await newOwner(page, testInfo, email);

    // This run has no worker, so the import stays queued and the wait stays up.
    // There is no way to skip it: the wait ends when the import does.
    await page.getByLabel(onboarding.website.label).fill("example.com");
    await page.getByRole("button", { name: onboarding.website.continue }).click();
    await expect(page).toHaveURL(/\/onboarding\/reading\?documentId=/);
    await expect(page.getByText(onboarding.reading.slides.answers)).toBeVisible();
    await page.getByRole("button", { name: onboarding.reading.next }).click();
    await expect(page.getByText(onboarding.reading.slides.booking)).toBeVisible();
    await expect(page.getByRole("main").getByRole("button")).toHaveCount(2);
    await expectHeaderActionInWindow(page, onboarding.shell.signOut);

    // A failed import ends the wait by itself.
    await database.db.update(websiteIngestionJobs).set({ status: "failed" }).where(eq(websiteIngestionJobs.businessId, businessId));

    // No phone step: the number comes right after the website.
    await expect(page).toHaveURL("/onboarding/number");

    // Onboarding goes forward only: an earlier page lands on the current step.
    await page.goto("/onboarding/website");
    await expect(page).toHaveURL("/onboarding/number");
    await page.goto("/onboarding/business");
    await expect(page).toHaveURL("/onboarding/number");
    await page.goto("/onboarding/verify-phone");
    await expect(page).toHaveURL("/onboarding/number");

    // No goal question: the attribution question comes next.
    await leaveNumberStep(page);
    await expect(page).toHaveURL("/onboarding/attribution");
    await page.goto("/onboarding/goal");
    await expect(page).toHaveURL("/onboarding/attribution");

    await page.getByRole("button", { name: onboarding.attribution.options.google }).click();
    await page.getByRole("button", { name: onboarding.attribution.continue }).click();
    await expect(page).toHaveURL("/onboarding/meet");
    await expect(page.getByRole("heading", { name: onboarding.meet.title })).toBeVisible();

    // Browser back from Meet your agent doesn't reopen the attribution form.
    await page.goBack();
    await expect(page).toHaveURL("/onboarding/meet");

    // Skipping the number leaves the browser test in place.
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
    const name = page.getByLabel(onboarding.meet.name);
    await name.fill("Maya");
    await name.blur();
    await expect.poll(async () => (await database.db.execute<{ name: string }>(sql`select name from public.agents where business_id = ${businessId}`)).rows[0]?.name).toBe("Maya");
    await page.reload();
    await expect(page.getByLabel(onboarding.meet.name)).toHaveValue("Maya");

    await page.getByRole("button", { name: onboarding.meet.finish }).click();
    await expect(page).toHaveURL("/");
    const [row] = await database.db.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, businessId));
    expect(row?.stage).toBe("complete");

    // A finished workspace still opens the first step to create another one.
    await page.getByRole("button", { name: /^Onboarding Path / }).click();
    await page.getByRole("menuitem", { name: nav.sidebar.createBusiness }).click();
    await expect(page).toHaveURL("/onboarding/business?create=true");
    await expect(page.getByLabel(onboarding.businessName.label)).toHaveValue("");

    // Setting up the second one, Back to dashboard returns to the first, as it was.
    await page.getByLabel(onboarding.businessName.label).fill(`Second Path ${randomUUID().slice(0, 8)}`);
    const second = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    secondBusinessId = (await (await second).json() as { businessId: string }).businessId;
    await expect(page).toHaveURL("/onboarding/website");
    await expectHeaderActionInWindow(page, onboarding.shell.backToDashboard);
    await page.getByRole("button", { name: onboarding.shell.backToDashboard }).click();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("button", { name: /^Onboarding Path / })).toBeVisible();
    const [secondRow] = await database.db.select({ stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, secondBusinessId));
    expect(secondRow?.stage).toBe("website");
  } finally {
    if (secondBusinessId) await database.db.execute(sql`delete from public.businesses where id = ${secondBusinessId}`);
    await removeFixtures(database, email, businessId);
    await database.pool.end();
  }
});

test("the no-website path asks the language, and with no trial Meet your agent opens Home", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const email = `${prefix}-${randomUUID()}@example.invalid`;
  let businessId: string | undefined;
  try {
    businessId = await newOwner(page, testInfo, email);
    await page.getByRole("button", { name: onboarding.website.skip }).click();
    await expect(page).toHaveURL("/onboarding/language");
    await page.goto("/onboarding/website");
    await expect(page).toHaveURL("/onboarding/language");
    await page.getByRole("button", { name: onboarding.language.continue }).click();
    await leaveNumberStep(page);
    await expect(page).toHaveURL("/onboarding/attribution");
    // The question has no skip: Continue waits for an answer.
    await expect(page.getByRole("button", { name: onboarding.attribution.continue })).toBeDisabled();
    await page.getByRole("button", { name: onboarding.attribution.options.other }).click();
    await page.getByRole("button", { name: onboarding.attribution.continue }).click();
    await expect(page).toHaveURL("/onboarding/meet");

    // Without a trial there are no plans after Meet your agent: it opens Home.
    await page.getByRole("button", { name: onboarding.meet.finish }).click();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await removeFixtures(database, email, businessId);
    await database.pool.end();
  }
});

test.describe("an owner in Canada", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("a used trial offers only the paid plans, with no other country to pick", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const database = migrator();
    const email = `${prefix}-${randomUUID()}@example.invalid`;
    let businessId: string | undefined;
    try {
      businessId = await newOwner(page, testInfo, email);
      const owner = (await database.db.execute<{ id: string }>(sql`select id from public.users where email = ${email}`)).rows[0];
      expect(owner?.id).toBeTruthy();
      await database.db.execute(sql`insert into public.number_trials (business_id, user_id, verified_phone, status) values (${businessId}, ${owner!.id}, '+14165550199', 'reserved')`);

      await page.getByRole("button", { name: onboarding.website.skip }).click();
      await expect(page).toHaveURL("/onboarding/language");
      await page.getByRole("button", { name: onboarding.language.continue }).click();

      // No phone step: the number comes right after the language.
      await expect(page).toHaveURL("/onboarding/number");
      await expect(page.getByText(onboarding.number.planRequired)).toBeVisible();
      // The page's title is about the plans it shows.
      await expect(page.getByRole("heading", { name: onboarding.plan.title })).toBeVisible();
      await expect(page.getByRole("heading", { name: onboarding.number.title })).toHaveCount(0);
      // Only the paid plans show. Numbers come from Canada, the browser's country, so there's no other country to pick and no way on without one.
      await expect(page.getByRole("button", { name: onboarding.plan.trial.start })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.plan.subscribe })).toHaveCount(2);
      await expect(page.getByRole("button", { name: onboarding.number.skipLater })).toHaveCount(0);
      await expect(page.getByRole("combobox", { name: onboarding.number.country.label })).toHaveCount(0);
      await expect(page.getByRole("button", { name: onboarding.number.country.continue })).toHaveCount(0);
    } finally {
      await removeFixtures(database, email, businessId);
      await database.pool.end();
    }
  });

  test("the number step's plans open on monthly prices, and back leaves without bouncing through earlier steps", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const database = migrator();
    const email = `${prefix}-${randomUUID()}@example.invalid`;
    let businessId: string | undefined;
    try {
      businessId = await newOwner(page, testInfo, email);
      const owner = (await database.db.execute<{ id: string }>(sql`select id from public.users where email = ${email}`)).rows[0];
      await database.db.execute(sql`insert into public.number_trials (business_id, user_id, verified_phone, status) values (${businessId}, ${owner!.id}, '+14165550198', 'reserved')`);
      await page.getByRole("button", { name: onboarding.website.skip }).click();
      await expect(page).toHaveURL("/onboarding/language");
      await page.getByRole("button", { name: onboarding.language.continue }).click();
      await expect(page).toHaveURL("/onboarding/number");
      await expect(page.getByText(onboarding.number.planRequired)).toBeVisible();

      // Monthly is selected, with Starter at $30 and Pro at $100; annual is one click away.
      await expect(page.getByRole("tab", { name: onboarding.plan.billingInterval.monthly })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByText("$30", { exact: true }).first()).toBeVisible();
      await expect(page.getByText("$100", { exact: true }).first()).toBeVisible();
      await page.getByRole("tab", { name: new RegExp(`^${onboarding.plan.billingInterval.annual}`) }).click();
      await expect(page.getByRole("tab", { name: new RegExp(`^${onboarding.plan.billingInterval.annual}`) })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByText("$100", { exact: true })).toHaveCount(0);

      // The earlier steps left no history entries, so back doesn't send each one forward to the plans again.
      const visited: string[] = [];
      page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname); });
      await page.goBack();
      await page.waitForLoadState("load");
      await page.waitForTimeout(1_500);
      expect(visited.length).toBeGreaterThan(0);
      expect(visited.filter((path) => /^\/onboarding\/(business|website|language|reading)/.test(path))).toEqual([]);
    } finally {
      await removeFixtures(database, email, businessId);
      await database.pool.end();
    }
  });
});

test.describe("a business in a country without numbers", () => {
  test.use({ timezoneId: "Europe/Belgrade" });

  test("lands on the way on without a number, with its country chosen", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const database = migrator();
    const email = `${prefix}-${randomUUID()}@example.invalid`;
    let businessId: string | undefined;
    try {
      businessId = await newOwner(page, testInfo, email);
      await page.getByRole("button", { name: onboarding.website.skip }).click();
      await expect(page).toHaveURL("/onboarding/language");
      await page.getByRole("button", { name: onboarding.language.continue }).click();
      await expect(page).toHaveURL("/onboarding/number");
      // The time zone points to Serbia, where we sell no numbers. The step names it, with no control to pick another.
      await expect(page.getByText("Serbia", { exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: onboarding.number.country.label })).toHaveCount(0);
      await page.getByRole("button", { name: onboarding.number.country.continue }).click();
      await expect(page).toHaveURL("/onboarding/attribution");
    } finally {
      await removeFixtures(database, email, businessId);
      await database.pool.end();
    }
  });
});
