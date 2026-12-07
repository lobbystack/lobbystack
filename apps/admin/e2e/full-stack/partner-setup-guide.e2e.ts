import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { partners } from "@lobbystack/db";

import intros from "../../public/locales/en/intros.json" with { type: "json" };
import partnerCopy from "../../public/locales/en/partner.json" with { type: "json" };

import { migrator, removeFixtures, type Migrator } from "../fixtures/full-stack";
import { showPageIntros } from "../fixtures/page-intros";
import { setTier, signUpPartner } from "../fixtures/partner";

// A new partner lands in the console with the setup guide open in the corner.
// Each step opens the page that does it and checks itself off from what the
// partner set up; skips stay for the whole team after a reload. The Packages
// page opens with its intro card, which links the Help Center. This server
// bills tiers and has no Stripe Connect, so an owner's guide lists the brand,
// a demo, the first business and a tier.

const prefix = "partner-setup-guide";
const guide = partnerCopy.setupGuide;
let database: Migrator;

test.beforeAll(() => { database = migrator(); });
test.afterAll(async () => { await database.pool.end(); });

const patched = (response: { url(): string; request(): { method(): string } }) => response.url().endsWith("/api/partner/setup") && response.request().method() === "PATCH";

test("a new partner follows the setup guide from its first business to its tier, and meets the Packages page's intro card", async ({ page, context, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    await showPageIntros(context, baseURL!);
    const partner = await signUpPartner(page, testInfo, prefix);
    emails.push(partner.email);
    await page.waitForURL(`**/partner/${partner.partnerId}/businesses`);

    // The guide opens on the first step, and the first page opens no intro card.
    const panel = page.getByRole("region", { name: guide.title });
    await expect(panel).toBeVisible();
    await expect(panel.getByText(guide.progress.replace("{{completed}}", "0").replace("{{total}}", "4"))).toBeVisible();
    for (const step of ["brand", "demo", "business", "tier"] as const) await expect(panel.getByRole("button", { name: guide.steps[step].title })).toBeVisible();
    await expect(panel.getByRole("button", { name: guide.steps.payments.title })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // A step's button opens its page, and the guide stays open there.
    await panel.getByRole("link", { name: guide.steps.brand.action }).click();
    await page.waitForURL(`**/partner/${partner.partnerId}/branding`);
    await expect(panel).toBeVisible();

    // Skipping the brand and the demo saves both for the team.
    let skip = page.waitForResponse(patched);
    await panel.getByRole("button", { name: guide.skip, exact: true }).click();
    expect((await skip).ok()).toBe(true);
    // The skipped step's panel closes as the next one opens.
    await expect(panel.getByText(guide.steps.brand.description)).toBeHidden();
    await expect(panel.getByText(guide.steps.demo.description)).toBeVisible();
    skip = page.waitForResponse(patched);
    await panel.getByRole("button", { name: guide.skip, exact: true }).click();
    expect((await skip).ok()).toBe(true);
    await expect(panel.getByText(guide.steps.business.description)).toBeVisible();
    const [stored] = await database.db.select({ skipped: partners.setupGuideSkippedSteps }).from(partners).where(eq(partners.id, partner.partnerId));
    expect(stored!.skipped).toEqual(["brand", "demo"]);

    // The empty Businesses page creates the first business, which checks its step off while its owner hasn't joined.
    await panel.getByRole("link", { name: guide.steps.business.action }).click();
    await page.waitForURL(`**/partner/${partner.partnerId}/businesses`);
    const empty = page.locator("[data-slot='empty-state']");
    await expect(empty.getByText(partnerCopy.businesses.empty.description)).toBeVisible();
    await empty.getByRole("button", { name: partnerCopy.businesses.create.action, exact: true }).click();
    const form = page.getByRole("dialog", { name: partnerCopy.businesses.create.title });
    const businessName = `Harbor Dental ${randomUUID().slice(0, 8)}`;
    await form.getByLabel(partnerCopy.businesses.create.nameLabel, { exact: true }).fill(businessName);
    await form.getByLabel(partnerCopy.businesses.create.ownerLabel, { exact: true }).fill(`owner-${randomUUID().slice(0, 8)}@example.test`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/partner/businesses") && response.request().method() === "POST");
    await form.getByRole("button", { name: partnerCopy.businesses.create.submit, exact: true }).click();
    const response = await created;
    expect(response.ok()).toBe(true);
    businessIds.push((await response.json() as { businessId: string }).businessId);
    await expect(panel.getByText(guide.ownerWaiting)).toBeVisible();
    await expect(panel.getByText(guide.progress.replace("{{completed}}", "3").replace("{{total}}", "4"))).toBeVisible();

    // Minimized, the guide stays minimized after a reload, with the skips the server holds.
    await panel.getByRole("button", { name: guide.minimize }).click();
    await expect(panel).toBeHidden();
    await page.reload();
    const reopen = page.getByRole("button", { name: new RegExp(`^${guide.title}`) });
    await expect(reopen).toBeVisible();
    await reopen.click();
    await expect(panel.getByText(guide.steps.tier.description)).toBeVisible();

    // The Packages page opens with its intro card, which links the Help Center in the console.
    await page.goto(`/partner/${partner.partnerId}/packages`);
    const card = page.getByRole("dialog", { name: intros.pages.partner_packages.title });
    await expect(card).toBeVisible();
    await expect(card.getByRole("link", { name: intros.actions.readGuide })).toHaveAttribute("href", "https://docs.lobbystack.com/white-label/packages");
    await card.getByRole("button", { name: intros.actions.getStarted }).click();
    await expect(card).toBeHidden();
    const userId = (await database.db.execute<{ id: string }>(sql`select id from public.users where email = ${partner.email}`)).rows[0]!.id;
    await expect.poll(async () => (await database.db.execute<{ intro: string }>(sql`select intro from public.user_page_intros where user_id = ${userId} order by intro`)).rows.map(({ intro }) => intro)).toEqual(["dashboard", "partner_packages"]);

    // Paying for a tier finishes the guide, which reads itself again on the next page, says so and goes away.
    await setTier(database, partner.partnerId, "active");
    await page.getByRole("link", { name: partnerCopy.nav.team, exact: true }).click();
    await page.waitForURL(`**/partner/${partner.partnerId}/team`);
    await expect(page.getByText(guide.finished)).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(page.getByRole("button", { name: new RegExp(`^${guide.title}`) })).toHaveCount(0);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
