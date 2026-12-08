import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { businesses, createDatabaseClient, outboxMessages } from "@lobbystack/db";

import agent from "../public/locales/en/agent.json" with { type: "json" };
import onboarding from "../public/locales/en/onboarding.json" with { type: "json" };

import { completeSignupEmailVerification, isolateAuthRateLimit } from "./fixtures/email-verification";

const password = "Pronunciations-Password-123!";
const prefix = "pronunciations";
const copy = agent.pronunciations;
const named = (key: string, word: string) => key.replace("{{word}}", word);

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

/** Fills the open dialog and saves it, waiting for the list to save. */
async function saveWord(page: Page, word: string, sayAs: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(copy.word, { exact: true }).fill(word);
  await dialog.getByLabel(copy.sayAs, { exact: true }).fill(sayAs);
  const saved = page.waitForResponse((response) => response.url().includes("/api/pronunciations?") && response.request().method() === "PUT");
  await dialog.getByRole("button", { name: copy.save, exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(dialog).toHaveCount(0);
}

test("an owner adds, edits and deletes how agents say a word", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const email = `${prefix}-${randomUUID()}@example.invalid`;
  let businessId: string | undefined;
  try {
    const stored = async () => (await database.db.select({ pronunciations: businesses.pronunciations }).from(businesses).where(eq(businesses.id, businessId!)))[0]?.pronunciations;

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
    await page.getByLabel(onboarding.businessName.label).fill(`Pronunciations ${randomUUID().slice(0, 8)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    businessId = (await (await created).json() as { businessId: string }).businessId;
    await page.waitForURL((url) => !url.pathname.endsWith("/onboarding/business"));
    await page.waitForLoadState("networkidle");
    // The rest of onboarding has its own journeys; the dashboard opens once it's complete.
    await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, businessId));

    await page.goto("/business");
    const section = page.getByRole("region", { name: copy.title });
    await expect(section.getByText(copy.empty, { exact: true })).toBeVisible();

    // Add a word.
    await section.getByRole("button", { name: copy.add, exact: true }).click();
    await expect(page.getByRole("dialog").getByRole("heading", { name: copy.addTitle })).toBeVisible();
    await saveWord(page, "Nguyen", "win");
    await expect(section.getByText("Nguyen", { exact: true })).toBeVisible();
    await expect(section.getByText("win", { exact: true })).toBeVisible();
    expect(await stored()).toEqual([{ word: "Nguyen", sayAs: "win" }]);
    const refreshes = await database.db.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "snapshot.refresh")));
    expect(refreshes.map((row) => row.payload)).toContainEqual({ businessId, reason: "pronunciations_updated" });

    // The same word again, in another case, is refused on its field.
    await section.getByRole("button", { name: copy.add, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(copy.word, { exact: true }).fill("NGUYEN");
    await dialog.getByLabel(copy.sayAs, { exact: true }).fill("other");
    await dialog.getByRole("button", { name: copy.save, exact: true }).click();
    await expect(dialog.getByText(copy.duplicate, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: copy.cancel, exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // Edit it.
    await section.getByRole("button", { name: named(copy.edit, "Nguyen"), exact: true }).click();
    await expect(page.getByRole("dialog").getByLabel(copy.sayAs, { exact: true })).toHaveValue("win");
    await saveWord(page, "Nguyen", "nwen");
    await expect(section.getByText("nwen", { exact: true })).toBeVisible();
    await page.reload();
    await expect(section.getByText("nwen", { exact: true })).toBeVisible();
    expect(await stored()).toEqual([{ word: "Nguyen", sayAs: "nwen" }]);

    // Delete it.
    const deleted = page.waitForResponse((response) => response.url().includes("/api/pronunciations?") && response.request().method() === "PUT");
    await section.getByRole("button", { name: named(copy.delete, "Nguyen"), exact: true }).click();
    expect((await deleted).ok()).toBe(true);
    await expect(section.getByText(copy.empty, { exact: true })).toBeVisible();
    expect(await stored()).toEqual([]);
  } finally {
    await removeFixtures(database, email, businessId);
    await database.pool.end();
  }
});
