import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { businesses, enqueueOutbox, numberWaitlist } from "@lobbystack/db";

import { migrator, removeFixtures, signUpOwner, type Migrator } from "../fixtures/full-stack";

// An owner who joined the number waitlist hears once numbers open in their
// country, in their language: from the number step's waitlist request,
// through the worker's hourly number trial sweep and Mailpit, to the phone
// page the button opens. The full-stack run sells French numbers through
// registration (NUMBER_REGISTRATION_COUNTRIES=FR).

const prefix = "number-waitlist-email";
const mailpit = process.env.MAILPIT_API_URL;
let database: Migrator;

test.use({ timezoneId: "Europe/Paris" });

test.beforeAll(() => { database = migrator(); });
test.afterAll(async () => { await database.pool.end(); });

type MailpitMessage = { ID: string; Subject: string };

async function emailsTo(address: string): Promise<MailpitMessage[]> {
  const response = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  return ((await response.json()) as { messages: MailpitMessage[] }).messages;
}

test("an owner on the French waitlist gets an email in French whose button opens the phone page", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  expect(mailpit, "scripts/e2e-local.sh sets MAILPIT_API_URL").toBeTruthy();
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix, { locale: "fr" });
    emails.push(owner.email);
    businessIds.push(owner.businessId);

    // The number step's "Email me when they're available", as the owner pressed it.
    const joined = await page.evaluate(async (businessId) => {
      const response = await fetch(`/api/onboarding/numbers?businessId=${encodeURIComponent(businessId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ countryCode: "FR" }) });
      return response.status;
    }, owner.businessId);
    expect(joined).toBe(200);
    // The workspace's numbers come from France.
    await database.db.update(businesses).set({ numberCountry: "FR" }).where(eq(businesses.id, owner.businessId));

    // The hourly sweep, run now instead of waiting for the scheduler.
    await database.db.transaction(async (tx) => {
      await enqueueOutbox(tx, { topic: "numberTrial.sweep", businessId: owner.businessId, aggregateType: "business", aggregateId: owner.businessId, dedupeKey: `e2e-number-waitlist:${randomUUID()}`, payload: {} });
    });

    // The inbox also holds the sign-up verification code.
    const subject = "Les numéros de téléphone sont maintenant disponibles en France";
    await expect.poll(async () => (await emailsTo(owner.email)).filter((email) => email.Subject === subject).length, { timeout: 60_000 }).toBe(1);
    const email = (await emailsTo(owner.email)).find((message) => message.Subject === subject);
    const message = await (await fetch(`${mailpit}/api/v1/message/${email!.ID}`)).json() as { HTML: string; Text: string };
    expect(message.Text).toContain("Vous nous aviez demandé de vous prévenir.");
    expect(message.Text).toContain("Se désabonner : ");
    const link = /<a href="([^"]+)"[^>]*>Choisir un numéro<\/a>/.exec(message.HTML)?.[1];
    expect(link).toMatch(/\/agents\/primary\/channels\/phone$/);
    const [entry] = await database.db.select({ notifiedAt: numberWaitlist.notifiedAt }).from(numberWaitlist).where(eq(numberWaitlist.businessId, owner.businessId));
    expect(entry?.notifiedAt).toBeInstanceOf(Date);

    // The button lands on the agent's phone page.
    await page.goto(new URL(link!).pathname);
    await expect(page).toHaveURL(/\/agents\/[^/]+\/channels\/phone$/);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
