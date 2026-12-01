import { expect, test, type Page } from "@playwright/test";

import { COOKIE_CONSENT_STORAGE_KEY, COOKIE_CONSENT_VERSION } from "../src/marketing/lib/cookie-consent";

// The site's search page runs Pagefind, which compiles its engine from
// WebAssembly. The production server sends the marketing CSP, so this fails
// when that policy blocks WebAssembly.

const app = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:13000";
const site = `http://lobbystack.localhost:${new URL(app).port || "13000"}`;

async function openSearch(page: Page, path: string) {
  // Decided already, so the cookie banner stays out of the way.
  await page.addInitScript(([key, value]) => localStorage.setItem(key as string, value as string), [
    COOKIE_CONSENT_STORAGE_KEY,
    JSON.stringify({ analytics: false, decidedAt: "2026-11-01T00:00:00.000Z", version: COOKIE_CONSENT_VERSION }),
  ]);
  // Every CSP violation and console error on the page, Pagefind's included.
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  await page.exposeFunction("reportViolation", (text: string) => problems.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { reportViolation: (text: string) => void }).reportViolation(
        `CSP ${event.violatedDirective} blocked ${event.blockedURI}`,
      );
    });
  });
  await page.goto(`${site}${path}`);
  return problems;
}

for (const [path, placeholder, query, headerLinks] of [
  ["/search/", "Search product pages, pricing, and posts", "pricing", ["Log in", "Try for free"]],
  ["/fr/search/", "Rechercher pages produit, tarifs et articles", "tarifs", ["Connexion", "Essayer gratuitement"]],
] as const) {
  test(`${path} finds pages without a CSP error`, async ({ page }) => {
    const problems = await openSearch(page, path);
    const box = page.getByRole("combobox", { name: placeholder });
    await box.fill(query);
    // Pagefind lists the pages it found as options under the box.
    const results = page.getByRole("listbox");
    await expect(results.getByRole("option").first()).toBeVisible();
    expect(problems.filter((text) => /Content Security Policy|CSP |WebAssembly|pagefind/i.test(text))).toEqual([]);

    // Excerpts quote the page's own content, not the site header.
    const excerpts = results.locator(".pf-searchbox-result-excerpt:not(.pf-skeleton)");
    await expect(excerpts.first()).toBeVisible();
    for (const excerpt of await excerpts.allInnerTexts()) {
      for (const link of headerLinks) expect(excerpt).not.toContain(link);
    }
  });
}
