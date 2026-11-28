import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { businesses, createDatabaseClient } from "@lobbystack/db";

import agent from "../public/locales/en/agent.json" with { type: "json" };
import onboarding from "../public/locales/en/onboarding.json" with { type: "json" };

import { completeSignupEmailVerification, isolateAuthRateLimit } from "./fixtures/email-verification";

// AI writes the business profile from the knowledge, so Business details only
// shows it: no edit control, and the API that saves the page refuses one.

const password = "Business-Profile-Password-123!";
const prefix = "business-profile";
const PROFILE = "Harbor Dental is a family dental clinic in Toronto.\nPlans and prices:\nA cleaning costs $120.";

function migrator() {
  const databaseUrl = process.env.REPLACEMENT_E2E_DATABASE_URL;
  if (!databaseUrl) throw new Error("The disposable E2E database is required.");
  return createDatabaseClient("lobbystack_migrator", { DATABASE_URL: databaseUrl });
}

// Removes only this test's user and business, so copies running in parallel keep theirs.
async function removeFixtures(database: ReturnType<typeof migrator>, email: string, businessId: string | undefined): Promise<void> {
  if (businessId) await database.db.execute(sql`delete from public.businesses where id = ${businessId}`);
  await database.db.execute(sql`delete from public.outbox_messages where aggregate_id in (select id from public.users where email = ${email})`);
  await database.db.execute(sql`delete from public.verifications where identifier = ${`email-verification-otp-${email}`}`);
  await database.db.execute(sql`delete from public.users where email = ${email}`);
}

test("Business details shows the business profile read-only", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const email = `${prefix}-${randomUUID()}@example.invalid`;
  let businessId: string | undefined;
  try {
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
    await page.getByLabel(onboarding.businessName.label).fill(`Business Profile ${randomUUID().slice(0, 8)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    businessId = (await (await created).json() as { businessId: string }).businessId;
    await page.waitForURL((url) => !url.pathname.endsWith("/onboarding/business"));
    await page.waitForLoadState("networkidle");
    await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, businessId));

    // A new business has only the sign-up placeholder, which isn't a profile.
    await page.goto("/business");
    await expect(page.getByText(agent.fields.profile.label, { exact: true })).toBeVisible();
    await expect(page.getByText(agent.fields.profile.empty, { exact: true })).toBeVisible();
    await expect(page.getByText(/uses LobbyStack/)).toHaveCount(0);

    // Once the worker has written one, the page shows it and nothing edits it.
    await database.db.update(businesses).set({ summary: PROFILE, summarySource: "generated" }).where(eq(businesses.id, businessId));
    await page.reload();
    await expect(page.getByText(/Harbor Dental is a family dental clinic in Toronto\./).first()).toBeVisible();
    await expect(page.getByRole("button", { name: agent.actions.editField.replace("{{field}}", agent.fields.profile.label), exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: agent.fields.profile.viewLabel.replace("{{field}}", agent.fields.profile.label), exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(/A cleaning costs \$120\./)).toBeVisible();
    await expect(dialog.getByRole("textbox")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The API behind the page refuses a profile, and the saved one stays.
    const response = await page.request.patch(`${baseURL}/api/agent?businessId=${businessId}`, { data: { summary: "Written by hand." }, headers: { Origin: baseURL!, "Sec-Fetch-Site": "same-origin" } });
    expect(response.status()).toBe(422);
    expect((await database.db.select({ summary: businesses.summary }).from(businesses).where(eq(businesses.id, businessId)))[0]?.summary).toBe(PROFILE);
  } finally {
    await removeFixtures(database, email, businessId);
    await database.pool.end();
  }
});
