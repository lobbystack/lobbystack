import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { businesses, businessHours, createDatabaseClient } from "@lobbystack/db";

import agent from "../public/locales/en/agent.json" with { type: "json" };
import onboarding from "../public/locales/en/onboarding.json" with { type: "json" };

import { completeSignupEmailVerification, isolateAuthRateLimit } from "./fixtures/email-verification";

const password = "Opening-Hours-Password-123!";
const prefix = "opening-hours";
const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const label = (key: string, day: string) => key.replace("{{day}}", day);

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

/** Picks a time from a time picker, in 24-hour or 12-hour columns, whichever the browser shows. Returns the picker's text. */
async function pickTime(page: Page, name: string, hour: number, minute: string): Promise<string> {
  const picker = page.getByRole("button", { name, exact: true });
  await picker.click();
  await page.getByRole("listbox", { name: agent.hours.picker.hours }).waitFor();
  const period = page.getByRole("listbox", { name: agent.hours.picker.period });
  const twelveHour = await period.isVisible();
  const hourOption = twelveHour ? String(hour % 12 || 12) : String(hour).padStart(2, "0");
  await page.getByRole("listbox", { name: agent.hours.picker.hours }).getByRole("option", { name: hourOption, exact: true }).click();
  await page.getByRole("listbox", { name: agent.hours.picker.minutes }).getByRole("option", { name: minute, exact: true }).click();
  if (twelveHour) await period.getByRole("option", { name: hour < 12 ? "AM" : "PM", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox", { name: agent.hours.picker.hours })).toHaveCount(0);
  const text = (await picker.textContent()) ?? "";
  expect(text.startsWith(`${hourOption}:${minute}`)).toBe(true);
  return text;
}

async function dayAction(page: Page, day: string, action: string): Promise<void> {
  await page.getByRole("button", { name: label(agent.hours.dayOptions, day), exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

test("the owner sets Monday's hours, copies them to every day, and opens Sunday 24 hours", async ({ page }, testInfo) => {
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

    await page.getByLabel(onboarding.businessName.label).fill(`Opening Hours ${randomUUID().slice(0, 8)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/businesses") && response.request().method() === "POST");
    await page.getByRole("button", { name: onboarding.businessName.continue }).click();
    businessId = (await (await created).json() as { businessId: string }).businessId;
    await page.waitForURL((url) => !url.pathname.endsWith("/onboarding/business"));
    await page.waitForLoadState("networkidle");
    // The rest of onboarding has its own journeys; the dashboard opens once it's complete.
    await database.db.update(businesses).set({ onboardingStage: "complete" }).where(eq(businesses.id, businessId));

    // The link the setup guide uses opens the editor.
    await page.goto("/business#opening-hours");
    const editor = page.getByRole("dialog", { name: agent.hours.title });
    await expect(editor).toBeVisible();

    const monday = editor.getByRole("switch", { name: label(agent.hours.openOn, "Monday"), exact: true });
    if ((await monday.getAttribute("aria-checked")) !== "true") await monday.click();
    const opens = await pickTime(page, label(agent.hours.opensAt, "Monday"), 8, "30");
    const closes = await pickTime(page, label(agent.hours.closesAt, "Monday"), 18, "00");

    await dayAction(page, "Monday", agent.hours.copyToAll);
    for (const day of days) {
      await expect(editor.getByRole("button", { name: label(agent.hours.opensAt, day), exact: true })).toHaveText(opens);
      await expect(editor.getByRole("button", { name: label(agent.hours.closesAt, day), exact: true })).toHaveText(closes);
    }

    await dayAction(page, "Sunday", agent.hours.open24);
    await expect(editor.getByText(agent.hours.open24, { exact: true })).toBeVisible();
    await expect(editor.getByRole("button", { name: label(agent.hours.opensAt, "Sunday"), exact: true })).toHaveCount(0);

    const saved = page.waitForResponse((response) => response.url().includes("/api/hours?") && response.request().method() === "PUT");
    await editor.getByRole("button", { name: agent.hours.save, exact: true }).click();
    expect((await saved).ok()).toBe(true);
    await expect(editor).toBeHidden();

    const rows = await database.db.select({ dayOfWeek: businessHours.dayOfWeek, openMinutes: businessHours.openMinutes, closeMinutes: businessHours.closeMinutes }).from(businessHours)
      .where(and(eq(businessHours.businessId, businessId), isNull(businessHours.staffId))).orderBy(asc(businessHours.dayOfWeek));
    expect(rows).toEqual([{ dayOfWeek: 0, openMinutes: 0, closeMinutes: 1440 }, ...[1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, openMinutes: 510, closeMinutes: 1080 }))]);

    // Loaded again without the link's hash, so the editor opens from Edit.
    await page.goto("/business");
    await page.locator("#opening-hours").getByRole("button", { name: agent.hours.edit, exact: true }).click();
    await expect(editor).toBeVisible();
    for (const day of days.slice(0, 6)) {
      await expect(editor.getByRole("button", { name: label(agent.hours.opensAt, day), exact: true })).toHaveText(opens);
      await expect(editor.getByRole("button", { name: label(agent.hours.closesAt, day), exact: true })).toHaveText(closes);
    }
    await expect(editor.getByText(agent.hours.open24, { exact: true })).toBeVisible();
    await expect(editor.getByRole("switch", { name: label(agent.hours.openOn, "Sunday"), exact: true })).toHaveAttribute("aria-checked", "true");
  } finally {
    await removeFixtures(database, email, businessId);
    await database.pool.end();
  }
});
