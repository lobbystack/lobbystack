import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

import navCopy from "../../public/locales/en/nav.json" with { type: "json" };
import partnerCopy from "../../public/locales/en/partner.json" with { type: "json" };

import { migrator, removeFixtures, signUpOwner, type Migrator } from "../fixtures/full-stack";

// On a phone the partner console has the dashboard's bottom tab bar in place
// of the sidebar. Its Menu tab opens a full-screen sheet with the console's
// other pages and the way back to the business dashboard.

const prefix = "partner-mobile-navigation";
let database: Migrator;

test.beforeAll(() => { database = migrator(); });
test.afterAll(async () => { await database.pool.end(); });
test.use({ viewport: { width: 390, height: 844 } });

test("a business owner who is also a partner reaches every console page and the business dashboard on a phone", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);

    await page.goto("/partner/signup");
    await page.getByLabel(partnerCopy.signup.nameLabel, { exact: true }).fill(`${prefix} ${randomUUID().slice(0, 8)}`);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/partner/signup") && response.request().method() === "POST");
    await page.getByRole("button", { name: partnerCopy.signup.submit, exact: true }).click();
    const response = await created;
    expect(response.ok()).toBe(true);
    const { partnerId } = await response.json() as { partnerId: string };
    await page.waitForURL(`**/partner/${partnerId}/businesses`);

    const tabBar = page.getByRole("navigation", { name: navCopy.mobileNav.label, exact: true });
    const tab = (name: string) => tabBar.getByRole("link", { name, exact: true });
    const menuTab = tabBar.getByRole("button", { name: navCopy.mobileNav.menu, exact: true });
    await expect(tabBar).toBeVisible();
    await expect(page.locator('[data-slot="sidebar"]')).toHaveCount(0);
    await expect(tab(partnerCopy.nav.businesses)).toHaveAttribute("aria-current", "page");
    // The page ends above the tab bar, not under it.
    const content = await page.locator('[data-slot="sidebar-inset"]').boundingBox();
    const bar = await tabBar.boundingBox();
    expect((content?.y ?? 0) + (content?.height ?? 0)).toBeLessThanOrEqual((bar?.y ?? 0) + 1);

    await tab(partnerCopy.nav.demos).click();
    await page.waitForURL(`**/partner/${partnerId}/demos`);
    await expect(tab(partnerCopy.nav.demos)).toHaveAttribute("aria-current", "page");

    // Every page the sidebar lists beyond the tabs is in the menu sheet, and each one opens and closes the sheet.
    const sheet = page.getByRole("dialog", { name: navCopy.mobileNav.menu, exact: true });
    for (const [label, path] of [[partnerCopy.nav.packages, "packages"], [partnerCopy.nav.branding, "branding"], [partnerCopy.nav.team, "team"], [partnerCopy.nav.apiKeys, "api-keys"], [partnerCopy.nav.settings, "settings"]] as const) {
      await menuTab.click();
      await expect(sheet).toBeVisible();
      await sheet.getByRole("link", { name: label, exact: true }).click();
      await page.waitForURL(`**/partner/${partnerId}/${path}`);
      await expect(sheet).toBeHidden();
    }

    // The back button closes the sheet and leaves the page as it was.
    await menuTab.click();
    await expect(sheet).toBeVisible();
    await page.goBack();
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/partner/${partnerId}/settings$`));

    // The business dashboard is one row away, and it opens with its own tab bar.
    await menuTab.click();
    await sheet.getByRole("link", { name: partnerCopy.shell.businessDashboard, exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(tabBar.getByRole("link", { name: navCopy.mobileNav.tabs.home, exact: true })).toHaveAttribute("aria-current", "page");
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
