import { expect, test } from "@playwright/test";
import { and, eq } from "drizzle-orm";

import { conversations } from "@lobbystack/db";
import { refreshBusinessSnapshot } from "@lobbystack/domain";

import commonCopy from "../../public/locales/en/common.json" with { type: "json" };
import navCopy from "../../public/locales/en/nav.json" with { type: "json" };
import settings from "../../public/locales/en/settings.json" with { type: "json" };
import widget from "../../public/locales/en/widget.json" with { type: "json" };

import { migrator, removeFixtures, setPlan, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { startWidgetProvider } from "../fixtures/widget-provider";

// Website chat on Free, with no setting to turn it on: the owner adds a
// widget from the agent's Channels, puts its code on a website, and a visitor
// chats with the agent there. The owner reads the chat in the Inbox.

const prefix = "website-chat";
const hostOrigin = "http://localhost:18090";
let provider: Awaited<ReturnType<typeof startWidgetProvider>>;
let database: Migrator;

test.beforeAll(async () => { provider = await startWidgetProvider(); database = migrator(); });
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => provider.server.close((error) => error ? reject(error) : resolve()));
  await database.pool.end();
});

test("a Free owner adds the chat to their website, and a visitor chats with the agent there", async ({ browser, page }, testInfo) => {
  test.setTimeout(240_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "free_cloud");
    await refreshBusinessSnapshot({ db: database.db }, { businessId: owner.businessId });

    // The agent's Channels offer the website chat, and adding one opens the widget form.
    await page.goto("/agents/primary/channels");
    const main = page.locator("#dashboard-main-content");
    await expect(main.getByText(navCopy.channels.noWidget, { exact: true })).toBeVisible();
    await main.getByRole("button", { name: navCopy.channels.addToWebsite, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(settings.widget.fields.label, { exact: true }).fill("Main website");
    await dialog.getByLabel(settings.widget.fields.origins, { exact: true }).fill(hostOrigin);
    const created = page.waitForResponse((response) => response.url().includes("/api/widget-keys?") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: settings.widget.create.action, exact: true }).click();
    expect((await created).ok()).toBe(true);
    const widgetKey = (await dialog.locator("code").filter({ hasText: /^wk_live_/ }).innerText()).trim();
    await dialog.getByRole("button", { name: settings.widget.created.done, exact: true }).click();
    await expect(page.locator("article").filter({ hasText: "Main website" })).toBeVisible();

    // A visitor on the website asks a question and the agent answers.
    const visitor = await browser.newContext({ locale: "en" });
    try {
      const site = await visitor.newPage();
      await site.goto(`${hostOrigin}/widget-host?key=${encodeURIComponent(widgetKey)}`);
      await site.getByRole("button", { name: "Open chat", exact: true }).click();
      const frame = site.frameLocator('iframe[title="Chat with us"]');
      const composer = frame.getByRole("textbox", { name: widget.chat.composerPlaceholder, exact: true });
      await expect(composer).toBeEnabled();
      await composer.fill("What are your opening hours?");
      await composer.press("Enter");
      await expect(frame.getByText("We are open weekdays.", { exact: true })).toBeVisible({ timeout: 20_000 });
    } finally {
      await visitor.close();
    }
    await expect.poll(async () => (await database.db.select().from(conversations).where(and(eq(conversations.businessId, owner.businessId), eq(conversations.channel, "web_chat")))).length).toBe(1);

    // The owner reads it in the Inbox.
    await page.goto("/inbox");
    await page.getByRole("button", { name: commonCopy.channels.webChat, exact: true }).click();
    await expect(page.getByText("We are open weekdays.").first()).toBeVisible();
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
