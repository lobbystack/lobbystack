import { createHash, randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { eq } from "drizzle-orm";

import { defaultAgentIdOf, inboxItems, widgetKeys } from "@lobbystack/db";
import { createApiKey, refreshBusinessSnapshot } from "@lobbystack/domain";

import navCopy from "../../public/locales/en/nav.json" with { type: "json" };
import widget from "../../public/locales/en/widget.json" with { type: "json" };

import { migrator, removeFixtures, setPlan, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { startWidgetProvider } from "../fixtures/widget-provider";

// A website visitor has no phone on record. They leave a message with only an
// email; the agent saves it, Home shows the email with a mail link, and the v1
// API returns it.

const prefix = "web-message-email";
let provider: Awaited<ReturnType<typeof startWidgetProvider>>;
let database: Migrator;

test.beforeAll(async () => { provider = await startWidgetProvider(); database = migrator(); });
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => provider.server.close((error) => error ? reject(error) : resolve()));
  await database.pool.end();
});

test("a website visitor leaves a message with only an email, and the team sees the email", async ({ browser, page, request }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");
    const key = `message-e2e-${randomUUID()}`;
    await database.db.insert(widgetKeys).values({ businessId: owner.businessId, agentId: defaultAgentIdOf(owner.businessId), keyHash: createHash("sha256").update(key).digest("hex"), allowedOrigins: ["http://localhost:18090"], config: { title: owner.businessName, localeOverride: "en" } });
    await refreshBusinessSnapshot({ db: database.db }, { businessId: owner.businessId });

    // The visitor's chat, on a page that embeds the widget.
    const visitor = await browser.newContext({ locale: "en" });
    try {
      const site = await visitor.newPage();
      await site.goto(`http://localhost:18090/widget-host?key=${key}`);
      await site.getByRole("button", { name: "Open chat", exact: true }).click();
      const frame = site.frameLocator('iframe[title="Chat with us"]');
      const composer = frame.getByRole("textbox", { name: widget.chat.composerPlaceholder, exact: true });
      await expect(composer).toBeEnabled();
      await composer.fill("Please leave a message for the team: I'd like a quote. My email is ada@example.com.");
      await composer.press("Enter");
      await expect(frame.getByText("I've passed your request to the team.", { exact: true })).toBeVisible({ timeout: 20_000 });
    } finally {
      await visitor.close();
    }

    const [task] = await database.db.select({ id: inboxItems.id, metadata: inboxItems.metadata }).from(inboxItems).where(eq(inboxItems.businessId, owner.businessId));
    expect(task!.metadata).toMatchObject({ callbackEmail: "ada@example.com", channel: "web_chat" });
    expect(task!.metadata).not.toHaveProperty("callbackPhone");

    // Home lists the message with the email as a mail link.
    await page.goto("/");
    await expect(page.getByRole("link", { name: "ada@example.com", exact: true })).toHaveAttribute("href", "mailto:ada@example.com");

    // The bell lists the message the agent took, and opens its conversation.
    await page.locator("[data-notification-bell]:visible").click();
    const item = page.locator("[data-notification-panel] [data-kind=message_taken]");
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(navCopy.notifications.kinds.message_taken.title);
    await expect(item).toContainText(navCopy.notifications.kinds.message_taken.line.replace("{{caller}}", "Ada Lovelace"));
    await item.click();
    await expect(page).toHaveURL(/\/inbox\?conversation=/);

    // The v1 API returns it too.
    const { key: apiKey } = await createApiKey({ db: database.db }, { userId: owner.userId, businessId: owner.businessId, name: "Messages", scopes: ["messages:read"] });
    const listed = await request.get("/api/v1/messages", { headers: { authorization: `Bearer ${apiKey}` } });
    expect(listed.ok()).toBe(true);
    expect(((await listed.json()) as { data: unknown[] }).data).toEqual([expect.objectContaining({ id: task!.id, callback_email: "ada@example.com", callback_phone: null, channel: "web_chat" })]);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
