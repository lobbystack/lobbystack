import { expect, test, type Page } from "@playwright/test";

import { COOKIE_CONSENT_STORAGE_KEY, COOKIE_CONSENT_VERSION } from "../src/marketing/lib/cookie-consent";
import { MARKETING_CHAT_WIDGET_KEY } from "../src/marketing/lib/chat-widget";

// The marketing site loads LobbyStack's own chat widget from the production
// dashboard host. The test serves that loader from the local admin instead, so
// it never reaches production, and the bubble only talks to the host once
// someone opens it.

const app = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:13000";
const site = `http://lobbystack.localhost:${new URL(app).port || "13000"}`;
const PRODUCTION_LOADER = "https://app.lobbystack.com/embed.js**";

async function serveLoaderLocally(page: Page): Promise<string[]> {
  const requested: string[] = [];
  const loader = await (await page.request.get(`${app}/embed.js`)).text();
  await page.route(PRODUCTION_LOADER, async (route) => {
    requested.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/javascript", body: loader });
  });
  await page.addInitScript(([key, value]) => localStorage.setItem(key as string, value as string), [
    COOKIE_CONSENT_STORAGE_KEY,
    JSON.stringify({ analytics: false, decidedAt: "2026-11-01T00:00:00.000Z", version: COOKIE_CONSENT_VERSION }),
  ]);
  return requested;
}

test("the marketing homepage loads the chat widget after the page, in the page's language", async ({ page }) => {
  const requested = await serveLoaderLocally(page);
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy/i.test(message.text())) errors.push(message.text());
  });

  await page.goto(`${site}/`);
  await expect(page.getByRole("button", { name: "Open chat" })).toBeVisible();
  expect(requested).toEqual([`https://app.lobbystack.com/embed.js?key=${MARKETING_CHAT_WIDGET_KEY}`]);
  await expect(page.locator(`script[data-widget-key="${MARKETING_CHAT_WIDGET_KEY}"]`)).toHaveCount(1);

  await page.goto(`${site}/fr/`);
  await expect(page.getByRole("button", { name: "Ouvrir la discussion" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the dashboard doesn't load the marketing chat widget", async ({ page }) => {
  const requested = await serveLoaderLocally(page);
  await page.goto(`${app}/login`);
  await page.waitForLoadState("load");
  // The marketing pages add the loader once the browser is idle after load; give the dashboard the same chance.
  await page.evaluate(() => new Promise((resolve) => requestIdleCallback(() => resolve(null), { timeout: 3000 })));
  expect(requested).toEqual([]);
  await expect(page.locator("script[data-widget-key]")).toHaveCount(0);
  await expect(page.locator(".lobby-widget-bubble")).toHaveCount(0);
});
