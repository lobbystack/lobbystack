import { createHash, randomUUID } from "node:crypto";

import { expect, test, type APIRequestContext } from "@playwright/test";
import { and, eq } from "drizzle-orm";

import { billingUsageEvents, conversations, defaultAgentIdOf, messages, productEvents, unitEconomicsEvents, widgetKeys } from "@lobbystack/db";
import { refreshBusinessSnapshot } from "@lobbystack/domain";

import navCopy from "../../public/locales/en/nav.json" with { type: "json" };
import widget from "../../public/locales/en/widget.json" with { type: "json" };

import { migrator, removeFixtures, setPlan, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { startWidgetProvider } from "../fixtures/widget-provider";

// A Free business's website chat against the real admin, worker, Redis and
// PostgreSQL: a visitor chats, then each limit turns a message away with the
// same neutral answer, before anything saves it.

const prefix = "web-chat-limits";
const hostOrigin = "http://localhost:18090";
let provider: Awaited<ReturnType<typeof startWidgetProvider>>;
let database: Migrator;

test.beforeAll(async () => { provider = await startWidgetProvider(); database = migrator(); });
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => provider.server.close((error) => error ? reject(error) : resolve()));
  await database.pool.end();
});

const NEUTRAL = { error: "The chat isn't available right now.", code: "chat_unavailable" };

async function widgetFor(businessId: string): Promise<string> {
  const key = `limits-e2e-${randomUUID()}`;
  await database.db.insert(widgetKeys).values({ businessId, agentId: defaultAgentIdOf(businessId), keyHash: createHash("sha256").update(key).digest("hex"), allowedOrigins: [hostOrigin], config: { title: "Limits test", localeOverride: "en" } });
  return key;
}

/** A visitor's session, as the loader on the business's site asks for one. */
async function session(request: APIRequestContext, widgetKey: string) {
  const visitorId = randomUUID();
  const response = await request.post("/api/widget/session", { headers: { origin: hostOrigin }, data: { widgetKey, visitorId } });
  expect(response.status()).toBe(200);
  return { visitorId, token: ((await response.json()) as { token: string }).token };
}

async function send(request: APIRequestContext, visitor: { visitorId: string; token: string }, content = "What are your hours?") {
  return await request.post("/api/widget/chat", { headers: { authorization: `Bearer ${visitor.token}`, "x-widget-parent-origin": hostOrigin }, data: { visitorId: visitor.visitorId, messageId: randomUUID(), content } });
}

const visitorMessages = async (businessId: string) => (await database.db.select({ id: messages.id }).from(messages).where(and(eq(messages.businessId, businessId), eq(messages.direction, "inbound")))).length;
const chats = async (businessId: string) => (await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.businessId, businessId))).length;
const refusals = async (businessId: string) => (await database.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "billing.website_chat_refused")))).map((row) => (row.properties as { reason?: string }).reason);

async function expectRefused(response: Awaited<ReturnType<typeof send>>) {
  expect(response.status()).toBe(403);
  expect(await response.json()).toEqual(NEUTRAL);
}

test("a Free business's visitor chats on its site, and a new chat past the month's allowance is turned away unsaved", async ({ browser, page }, testInfo) => {
  test.setTimeout(240_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "free_cloud");
    await refreshBusinessSnapshot({ db: database.db }, { businessId: owner.businessId });
    const key = await widgetFor(owner.businessId);

    // A visitor opens the chat on the business's site and gets an answer.
    const visitor = await browser.newContext({ locale: "en" });
    try {
      const site = await visitor.newPage();
      await site.goto(`${hostOrigin}/widget-host?key=${key}`);
      await site.getByRole("button", { name: "Open chat", exact: true }).click();
      const frame = site.frameLocator('iframe[title="Chat with us"]');
      const composer = frame.getByRole("textbox", { name: widget.chat.composerPlaceholder, exact: true });
      await expect(composer).toBeEnabled();
      await expect(composer).toHaveAttribute("maxlength", "1000");
      await composer.fill("What are your opening hours?");
      await composer.press("Enter");
      await expect(frame.getByText("We are open weekdays.", { exact: true })).toBeVisible({ timeout: 20_000 });

      // The month's conversations run out: the visitor's next message, in their open chat, still goes through,
      // since it counted once already. A new visitor sees the neutral line, and no chat starts.
      await database.db.insert(billingUsageEvents).values(Array.from({ length: 49 }, () => ({ businessId: owner.businessId, periodKey: new Date().toISOString().slice(0, 7), sourceKey: `chat:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: 1, isFinal: true, planAtRecordTime: "free_cloud", syncStatus: "skipped" })));
      await composer.fill("And on Saturday?");
      await composer.press("Enter");
      await expect(frame.getByText("We are open weekdays.", { exact: true })).toHaveCount(2, { timeout: 20_000 });
      const before = { messages: await visitorMessages(owner.businessId), chats: await chats(owner.businessId) };
      const newcomer = await browser.newContext({ locale: "en" });
      try {
        const otherSite = await newcomer.newPage();
        await otherSite.goto(`${hostOrigin}/widget-host?key=${key}`);
        await otherSite.getByRole("button", { name: "Open chat", exact: true }).click();
        const otherFrame = otherSite.frameLocator('iframe[title="Chat with us"]');
        const otherComposer = otherFrame.getByRole("textbox", { name: widget.chat.composerPlaceholder, exact: true });
        await expect(otherComposer).toBeEnabled();
        await otherComposer.fill("Hello?");
        await otherComposer.press("Enter");
        await expect(otherFrame.getByText(widget.chat.unavailable, { exact: true })).toBeVisible();
        await otherSite.screenshot({ path: testInfo.outputPath("website-chat-refused.png") });
      } finally {
        await newcomer.close();
      }
      expect({ messages: await visitorMessages(owner.businessId), chats: await chats(owner.businessId) }).toEqual(before);
      expect(await refusals(owner.businessId)).toEqual(["chat_allowance"]);
    } finally {
      await visitor.close();
    }
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a Free conversation takes 20 visitor messages, and Free's replies stop at $1 of AI a month", async ({ page, request }, testInfo) => {
  test.setTimeout(240_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, `${prefix}-cap`);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "free_cloud");
    await refreshBusinessSnapshot({ db: database.db }, { businessId: owner.businessId });
    const key = await widgetFor(owner.businessId);

    // A message over 1,000 characters never reaches the chat.
    const visitor = await session(request, key);
    expect((await send(request, visitor, "a".repeat(1_001))).status()).toBe(400);
    expect(await chats(owner.businessId)).toBe(0);

    // The first message starts the chat; nineteen more fill it, saved straight to the database so the
    // per-minute rate limit stays out of the way. The twenty-first gets the neutral answer and isn't saved.
    const first = await send(request, visitor, "Question 1");
    expect(first.status()).toBe(200);
    await first.text();
    const [chat] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.businessId, owner.businessId));
    await database.db.insert(messages).values(Array.from({ length: 19 }, (_, index) => ({ businessId: owner.businessId, conversationId: chat!.id, direction: "inbound", channel: "web_chat", body: `Question ${index + 2}`, status: "received" })));
    expect(await visitorMessages(owner.businessId)).toBe(20);
    await expectRefused(await send(request, visitor, "Question 21"));
    expect(await visitorMessages(owner.businessId)).toBe(20);

    // The month's replies cost $1 of AI, as the chat route records them: a new visitor gets the same answer.
    const now = new Date();
    await database.db.insert(unitEconomicsEvents).values({ businessId: owner.businessId, monthKey: now.toISOString().slice(0, 7), occurredAt: now, eventKey: `ai_generation:${randomUUID()}`, eventKind: "dashboard_ai", channel: "dashboard", costUsd: 1, operation: "widget.chat" });
    const chatsBefore = await chats(owner.businessId);
    await expectRefused(await send(request, await session(request, key)));
    expect(await chats(owner.businessId)).toBe(chatsBefore);
    expect(await refusals(owner.businessId)).toEqual(expect.arrayContaining(["message_cap", "ai_spend_cap"]));
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("Free's rate limits turn chat messages away with the same answer, and cap new sessions", async ({ page, request }, testInfo) => {
  test.setTimeout(240_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, `${prefix}-rate`);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "free_cloud");
    const key = await widgetFor(owner.businessId);

    // The limits count fixed one-minute windows, so start early in one.
    const secondsLeft = 60 - new Date().getUTCSeconds();
    if (secondsLeft < 40) await page.waitForTimeout(secondsLeft * 1_000 + 500);

    // 20 new sessions a minute per business, then a refusal.
    const visitors = [];
    for (let index = 0; index < 20; index += 1) visitors.push(await session(request, key));
    const refused = await request.post("/api/widget/session", { headers: { origin: hostOrigin }, data: { widgetKey: key, visitorId: randomUUID() } });
    expect(refused.status()).toBe(429);

    // And 20 messages a minute on one widget, across its visitors.
    for (let index = 0; index < 20; index += 1) {
      const response = await send(request, visitors[index % 2]!, `Question ${index + 1}`);
      expect(response.status()).toBe(200);
      await response.text();
    }
    const before = await visitorMessages(owner.businessId);
    await expectRefused(await send(request, visitors[0]!));
    expect(await visitorMessages(owner.businessId)).toBe(before);
    // A rate limit refusal records nothing.
    expect(await refusals(owner.businessId)).toEqual([]);
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});

test("a Starter owner hears once when the month's conversations reach 500, and the 501st is answered", async ({ page, request }, testInfo) => {
  test.setTimeout(240_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, `${prefix}-starter`);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");
    await refreshBusinessSnapshot({ db: database.db }, { businessId: owner.businessId });
    const key = await widgetFor(owner.businessId);
    await database.db.insert(billingUsageEvents).values({ businessId: owner.businessId, periodKey: new Date().toISOString().slice(0, 7), sourceKey: `chat:bulk:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: 499, isFinal: true, planAtRecordTime: "starter", syncStatus: "skipped" });
    for (let index = 0; index < 2; index += 1) {
      const response = await send(request, await session(request, key));
      expect(response.status()).toBe(200);
      await response.text();
    }
    await page.goto("/");
    await page.locator("[data-notification-bell]:visible").click();
    const item = page.locator("[data-notification-panel] [data-kind=conversations_used]");
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(navCopy.notifications.kinds.conversations_used.line.replace("{{included}}", "500"));
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
