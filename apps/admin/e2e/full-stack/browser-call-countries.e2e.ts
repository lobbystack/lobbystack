import { expect, test, type Page } from "@playwright/test";

import common from "../../public/locales/en/common.json" with { type: "json" };

import { migrator, removeFixtures, signUpOwner, type Migrator } from "../fixtures/full-stack";

// Browser calls follow the countries where numbers are sold. The full-stack
// server runs as the cloud and trusts Cloudflare's country header, which each
// test sends: the US sells numbers here, Bangladesh doesn't. A dashboard where
// the browser can't call keeps the chat test and drops the call, and the
// landing page's hero leaves out its call button.

const prefix = "browser-call-countries";
const app = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:13000";
const site = `http://lobbystack.localhost:${new URL(app).port || "13000"}`;
let database: Migrator;

test.beforeAll(() => { database = migrator(); });
test.afterAll(async () => { await database.pool.end(); });

const randomIp = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}`;

/**
 * The hero asks the app named at build time, production by default, whether
 * it can call. The test answers from the local admin with the country it
 * names, and keeps every other request off production.
 */
async function answerAvailabilityLocally(page: Page, country: string): Promise<{ answered: Promise<void> }> {
  let markAnswered: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => { markAnswered = resolve; });
  await page.route("https://app.lobbystack.com/**", async (route) => await route.abort());
  // Registered last, so it answers before the route above.
  await page.route("**/api/voice/live/availability", async (route) => {
    const response = await route.fetch({ url: `${app}/api/voice/live/availability`, headers: { "cf-ipcountry": country, origin: site } });
    await route.fulfill({ response, headers: { ...response.headers(), "access-control-allow-origin": site } });
    markAnswered();
  });
  return { answered };
}

for (const [country, calls] of [["US", true], ["BD", false]] as const) {
  test(`the dashboard ${calls ? "offers" : "leaves out"} the test call from ${country}, and keeps the chat test`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const emails: string[] = [];
    const businessIds: string[] = [];
    try {
      const owner = await signUpOwner(database, page, testInfo, `${prefix}-${country.toLowerCase()}`);
      emails.push(owner.email);
      businessIds.push(owner.businessId);
      await page.setExtraHTTPHeaders({ "x-real-ip": randomIp(), "cf-ipcountry": country });

      const answer = await page.request.get(`/api/voice/live/availability?businessId=${owner.businessId}`, { headers: { "cf-ipcountry": country } });
      expect(answer.headers()["cache-control"]).toBe("private, no-store");
      expect(await answer.json()).toEqual({ available: calls });

      await page.goto("/agents/primary");
      const trigger = page.getByRole("button", { name: calls ? common.testCall.trigger : common.testCall.chatTrigger, exact: true });
      await trigger.click();
      const window = page.getByRole("dialog");
      await expect(window.getByRole("textbox", { name: common.testWindow.message })).toBeVisible();
      await expect(window.getByRole("button", { name: common.testCall.start, exact: true })).toHaveCount(calls ? 1 : 0);

      // The setup guide lists hearing the agent only where it can be done.
      const setup = await page.request.get(`/api/setup?businessId=${owner.businessId}`, { headers: { "cf-ipcountry": country } });
      const steps = ((await setup.json()) as { steps: Array<{ id: string }> }).steps.map((step) => step.id);
      expect(steps.includes("testCall")).toBe(calls);
    } finally {
      await removeFixtures(database, { emails, businessIds });
    }
  });

  test(`the landing page ${calls ? "offers" : "leaves out"} the demo call from ${country}`, async ({ page }) => {
    const { answered } = await answerAvailabilityLocally(page, country);
    await page.goto(`${site}/`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await answered;
    if (calls) {
      await expect(page.getByRole("button", { name: "Start call", exact: true })).toBeVisible();
    } else {
      await page.waitForTimeout(250);
      await expect(page.getByRole("button", { name: "Start call", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Start AI voice demo" })).toHaveCount(0);
    }
  });
}
