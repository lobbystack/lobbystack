import { expect, test, type Page } from "@playwright/test";

import { COOKIE_CONSENT_STORAGE_KEY, COOKIE_CONSENT_VERSION } from "../src/marketing/lib/cookie-consent";
import { migrator, removeFixtures, signUp } from "./fixtures/full-stack";

// The marketing site's navbar asks the dashboard whether the visitor is signed
// in, and offers the dashboard instead of Log in and Try for free when they are.

const app = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:13000";
const site = `http://lobbystack.localhost:${new URL(app).port || "13000"}`;

async function openSite(page: Page, path: string) {
  // Decided already, so the cookie banner stays out of the way.
  await page.addInitScript(([key, value]) => localStorage.setItem(key as string, value as string), [
    COOKIE_CONSENT_STORAGE_KEY,
    JSON.stringify({ analytics: false, decidedAt: "2026-11-01T00:00:00.000Z", version: COOKIE_CONSENT_VERSION }),
  ]);
  const checked = page.waitForResponse((response) => response.url() === `${app}/api/marketing/session`);
  await page.goto(`${site}${path}`);
  return checked;
}

test("a signed-out visitor keeps Log in and Try for free", async ({ page }) => {
  const checked = await openSite(page, "/");
  expect(await checked.json()).toEqual({ signedIn: false });
  const header = page.locator("header.site-header");
  await expect(header.getByRole("link", { name: "Log in" })).toBeVisible();
  await expect(header.getByRole("link", { name: "Try for free" })).toBeVisible();
  await expect(header.getByRole("link", { name: "Dashboard" })).toHaveCount(0);
});

test("the Product menu opens the features index, and a feature card opens its page", async ({ page }) => {
  await openSite(page, "/");
  const nav = page.locator("header.site-header nav").first();
  await nav.getByRole("button", { name: "Product" }).click();
  // The open menu's panel renders outside the header, in a popup by the page's end.
  await page.getByRole("link", { name: "All features" }).click();
  await expect(page).toHaveURL(`${site}/features/`);

  const index = page.locator("#feature-index");
  await expect(index.getByRole("link")).toHaveCount(16);
  await index.getByRole("link", { name: /Notifications/ }).click();
  await expect(page).toHaveURL(`${site}/features/notifications/`);
  await expect(page.getByRole("heading", { level: 1, name: "Every call, summarized in your inbox" })).toBeVisible();
});

test("the menus open and move from the keyboard, and Escape closes them", async ({ page }) => {
  await openSite(page, "/fr/");
  const nav = page.locator("header.site-header nav").first();
  const product = nav.getByRole("button", { name: "Produit" });
  const solutions = nav.getByRole("button", { name: "Solutions" });

  await product.focus();
  await page.keyboard.press("Enter");
  await expect(product).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("link", { name: "Toutes les fonctionnalités" })).toBeVisible();

  await page.keyboard.press("ArrowRight");
  await expect(solutions).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(solutions).toHaveAttribute("aria-expanded", "true");
  await expect(product).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Réponse hors horaires" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(solutions).toHaveAttribute("aria-expanded", "false");
  await expect(solutions).toBeFocused();
  await expect(page.getByRole("link", { name: "Réponse hors horaires" })).toBeHidden();
});

// Spanish and French have the longest labels, so their panels are the widest.
for (const [path, labels] of [
  ["/es/", ["Producto", "Soluciones", "Recursos"]],
  ["/fr/", ["Produit", "Solutions", "Ressources"]],
] as const) {
  for (const width of [1024, 1280, 1440]) {
    test(`every ${path} menu panel stays inside the page's side margins at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openSite(page, path);
      // The header's inner row has the page's content width and side padding.
      const margins = await page.locator("header.site-header > div").first().evaluate((row) => {
        const box = row.getBoundingClientRect();
        const padding = Number.parseFloat(getComputedStyle(row).paddingLeft);
        return { left: box.left + padding, right: box.right - padding };
      });
      const nav = page.locator("header.site-header nav").first();
      for (const label of labels) {
        await nav.getByRole("button", { name: label }).click();
        const content = page.locator("[data-slot=navigation-menu-content][data-open]");
        await expect(content).toBeVisible();
        // The popup around the open panel, border included.
        const panel = content.locator("xpath=ancestor::*[@data-side][1]");
        // The popup grows and slides into place, so wait until it stops moving.
        let previous = "";
        await expect.poll(async () => {
          const current = JSON.stringify(await panel.boundingBox());
          const settled = current === previous;
          previous = current;
          return settled;
        }, { intervals: [250] }).toBe(true);
        const box = (await panel.boundingBox())!;
        expect(box.x, `${label} at ${width}px`).toBeGreaterThanOrEqual(margins.left - 1);
        expect(box.x + box.width, `${label} at ${width}px`).toBeLessThanOrEqual(margins.right + 1);
        await page.keyboard.press("Escape");
        await expect(content).toBeHidden();
      }
    });
  }
}

test("a signed-in visitor gets one Dashboard link in their language", async ({ page: signUpPage, context }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const { email } = await signUp(signUpPage, testInfo, "marketing-navbar");
  // The signup page sends a test header with every request, which would turn
  // the navbar's plain request into a CORS preflight, so the site gets its own tab.
  const page = await context.newPage();
  try {
    // Production serves the site and the dashboard on sibling hosts of one
    // site (lobbystack.com, app.lobbystack.com), so the browser sends the
    // dashboard's Lax session cookie with the navbar's request. Here they are
    // localhost and lobbystack.localhost, two sites, so the test lets the
    // cookie cross between them as it would in production.
    const cookies = await context.cookies(app);
    const session = cookies.find((cookie) => cookie.name.endsWith("session_token"));
    expect(session).toBeTruthy();
    await context.addCookies([{ ...session!, sameSite: "None", secure: true }]);

    // Where the desktop nav sits, which must not depend on the auth links.
    const navBox = async () => page.locator("header.site-header nav").first().boundingBox();
    const checked = await openSite(page, "/fr/");
    expect(await checked.json()).toEqual({ signedIn: true });

    const header = page.locator("header.site-header");
    const dashboard = header.getByRole("link", { name: "Tableau de bord" }).first();
    await expect(dashboard).toBeVisible();
    await expect(dashboard).toHaveAttribute("href", `${app}/?lng=fr`);
    await expect(header.getByRole("link", { name: "Connexion" })).toHaveCount(0);
    await expect(header.getByRole("link", { name: "Essayer gratuitement" })).toHaveCount(0);
    // The GitHub link sits right beside the Dashboard button, with no room
    // left over for the signed-out links.
    const github = await header.getByRole("link", { name: "LobbyStack sur GitHub" }).first().boundingBox();
    const dashboardBox = await dashboard.boundingBox();
    const gap = dashboardBox!.x - (github!.x + github!.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(12);
    const signedInNav = await navBox();

    // The phone menu offers the same single link.
    await page.setViewportSize({ width: 375, height: 812 });
    await header.locator('summary[aria-controls="site-mobile-menu"]').click();
    const menu = page.locator("#site-mobile-menu");
    await expect(menu.getByRole("link", { name: "Tableau de bord" })).toBeVisible();
    await expect(menu.getByRole("link", { name: "Connexion" })).toHaveCount(0);

    await menu.getByRole("link", { name: "Tableau de bord" }).click();
    await expect(page).toHaveURL(new RegExp(`^${app.replaceAll(".", "\\.")}/`));

    // Signed out, the nav stays where it was, so nothing shifts.
    await page.setViewportSize({ width: 1280, height: 800 });
    await context.clearCookies();
    const signedOut = await openSite(page, "/fr/");
    expect(await signedOut.json()).toEqual({ signedIn: false });
    await expect(header.getByRole("link", { name: "Connexion" })).toBeVisible();
    expect(await navBox()).toEqual(signedInNav);
  } finally {
    await removeFixtures(database, { emails: [email], businessIds: [] });
    await database.pool.end();
  }
});
