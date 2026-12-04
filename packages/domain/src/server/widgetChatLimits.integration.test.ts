import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { billingAccounts, billingUsageEvents, businesses, businessMemberships, businessNotifications, createDatabaseClient, operatorNotificationPreferences, outboxMessages, productEvents, unitEconomicsEvents, users, withBusinessTransaction } from "@lobbystack/db";

import { appendMessage, getOrCreateWidgetConversation } from "./conversations";
import { reserveTextReplyUsageInTransaction } from "./billing";
import { periodKeyFor } from "./usage";
import { admitWidgetChatMessage, canStartWidgetChat, loadWidgetChatLimits, readWidgetChatAiSpendCentsInTransaction, recordWidgetChatRefusal, WIDGET_CHAT_AI_OPERATION } from "./widgetChatLimits";

// Website chat's abuse limits against PostgreSQL, through the worker role the chat route uses.

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
  }
}
const admin = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
// The worker logs in as its own role, as in production: the functions that list a business's owners and admins check session_user.
const workerUrl = () => {
  const url = new URL(testUrl!);
  url.username = "lobbystack_worker";
  url.password = process.env.LOBBYSTACK_WORKER_PASSWORD ?? "worker";
  return url.toString();
};
const worker = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: workerUrl() }) : undefined;
const context = { db: worker?.db as NonNullable<typeof worker>["db"] };
const created: string[] = [];
const createdUsers: string[] = [];
afterAll(async () => {
  if (created.length) await admin?.db.delete(outboxMessages).where(inArray(outboxMessages.businessId, created));
  if (created.length) await admin?.db.delete(businesses).where(inArray(businesses.id, created));
  if (createdUsers.length) await admin?.db.delete(users).where(inArray(users.id, createdUsers));
  await Promise.all([admin?.pool.end(), worker?.pool.end()]);
});

type Plan = "free_cloud" | "starter" | "enterprise" | "self_hosted";

async function business(plan: Plan) {
  const businessId = randomUUID();
  created.push(businessId);
  await admin!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Website chat limits test", timezone: "UTC", businessType: "test", telemetryEnabled: true, ...(plan === "self_hosted" ? { deploymentMode: "self_hosted_standard" } : {}) });
  if (plan === "starter" || plan === "enterprise") await admin!.db.insert(billingAccounts).values({ businessId, billingKey: `test:${businessId}`, plan, subscriptionState: "active", billingInterval: "month", ...(plan === "enterprise" ? { source: "managed" } : {}) });
  return businessId;
}

/** A visitor's open chat with `sent` messages from them, each answered. */
async function chat(businessId: string, sent = 0) {
  const { conversationId } = await getOrCreateWidgetConversation(context, { businessId, widgetVisitorId: randomUUID() });
  for (let index = 0; index < sent; index += 1) {
    await appendMessage(context, { businessId, conversationId, body: `Question ${index}`, direction: "inbound", channel: "web_chat" });
    await appendMessage(context, { businessId, conversationId, body: `Answer ${index}`, direction: "outbound", channel: "web_chat", aiGenerated: true });
  }
  return conversationId;
}

/** A chat reply's recorded AI cost, as the chat route records it. */
async function replyCost(businessId: string, costUsd: number, input: { operation?: string; occurredAt?: Date } = {}) {
  const occurredAt = input.occurredAt ?? new Date();
  await admin!.db.insert(unitEconomicsEvents).values({ businessId, monthKey: occurredAt.toISOString().slice(0, 7), occurredAt, eventKey: `ai_generation:${randomUUID()}`, eventKind: "dashboard_ai", channel: "dashboard", costUsd, operation: input.operation ?? WIDGET_CHAT_AI_OPERATION });
}

async function usedChats(businessId: string, count: number, input: { plan?: string; periodKey?: string } = {}) {
  await admin!.db.insert(billingUsageEvents).values(Array.from({ length: count }, () => ({ businessId, periodKey: input.periodKey ?? periodKeyFor(), sourceKey: `chat:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: 1, isFinal: true, planAtRecordTime: input.plan ?? "free_cloud", syncStatus: "skipped" })));
}

/** A month's conversations in one row, for the counts past a few thousand. */
async function usedChatsAtOnce(businessId: string, count: number, plan: string) {
  await admin!.db.insert(billingUsageEvents).values({ businessId, periodKey: periodKeyFor(), sourceKey: `chat:bulk:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: count, isFinal: true, planAtRecordTime: plan, syncStatus: "skipped" });
}

/** A member of the business's team, with alert emails on unless `emailsOff`. */
async function member(businessId: string, role: string, input: { emailsOff?: boolean } = {}) {
  const userId = randomUUID();
  createdUsers.push(userId);
  const email = `${userId}@example.invalid`;
  await admin!.db.insert(users).values({ id: userId, email, normalizedEmail: email, name: "Team Member", emailVerified: true });
  await admin!.db.insert(businessMemberships).values({ businessId, userId, role, status: "active" });
  if (input.emailsOff) await admin!.db.insert(operatorNotificationPreferences).values({ businessId, userId, emailEnabled: false, smsEnabled: false, eventPreferences: {} });
  return { userId, email };
}

async function warnings(businessId: string) {
  const bell = await admin!.db.select({ params: businessNotifications.params, dedupeKey: businessNotifications.dedupeKey }).from(businessNotifications).where(and(eq(businessNotifications.businessId, businessId), eq(businessNotifications.kind, "conversations_used")));
  const emails = (await admin!.db.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "email.send")))).map((row) => row.payload as { template: string; to: string; variables: Record<string, string> }).filter((payload) => payload.template === "conversations_alert");
  const events = await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "billing.conversations_allowance_reached")));
  return { bell, emails, events };
}

const reservations = async (businessId: string) => (await admin!.db.select({ sourceKey: billingUsageEvents.sourceKey }).from(billingUsageEvents).where(and(eq(billingUsageEvents.businessId, businessId), eq(billingUsageEvents.usageKind, "chat_ai_tokens")))).map((row) => row.sourceKey);
const admit = (businessId: string, conversationId: string, answeredByAgent = true) => admitWidgetChatMessage(context, { businessId, conversationId, answeredByAgent });

describe.skipIf(!testUrl)("website chat limits against PostgreSQL", () => {
  it("reads each plan's limits from its entitlement", async () => {
    await expect(loadWidgetChatLimits(context, { businessId: await business("free_cloud") })).resolves.toEqual({ visitorMessagesPerConversation: 20, monthlyAiSpendCapCents: 100, challengeRequired: true, rateTier: "free" });
    await expect(loadWidgetChatLimits(context, { businessId: await business("starter") })).resolves.toEqual({ visitorMessagesPerConversation: 50, monthlyAiSpendCapCents: null, challengeRequired: false, rateTier: "paid" });
    await expect(loadWidgetChatLimits(context, { businessId: await business("enterprise") })).resolves.toEqual({ visitorMessagesPerConversation: 50, monthlyAiSpendCapCents: null, challengeRequired: false, rateTier: "unlimited" });
    await expect(loadWidgetChatLimits(context, { businessId: await business("self_hosted") })).resolves.toEqual({ visitorMessagesPerConversation: null, monthlyAiSpendCapCents: null, challengeRequired: false, rateTier: "unlimited" });
  });

  it("takes 20 visitor messages in a Free conversation, counting only the visitor's", async () => {
    const businessId = await business("free_cloud");
    const conversationId = await chat(businessId, 19);
    await expect(admit(businessId, conversationId)).resolves.toMatchObject({ allowed: true });
    await appendMessage(context, { businessId, conversationId, body: "Question 20", direction: "inbound", channel: "web_chat" });
    await expect(admit(businessId, conversationId)).resolves.toMatchObject({ allowed: false, reason: "message_cap", plan: "free_cloud" });
    // The team answering doesn't lift it.
    await expect(admit(businessId, conversationId, false)).resolves.toMatchObject({ allowed: false, reason: "message_cap" });
    // A visitor's other conversation starts again at none.
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
  });

  it("takes 50 visitor messages in a paid plan's conversation, and any number on a self-hosted server", async () => {
    const starter = await business("starter");
    const starterChat = await chat(starter, 49);
    await expect(admit(starter, starterChat)).resolves.toMatchObject({ allowed: true });
    await appendMessage(context, { businessId: starter, conversationId: starterChat, body: "Question 50", direction: "inbound", channel: "web_chat" });
    await expect(admit(starter, starterChat)).resolves.toMatchObject({ allowed: false, reason: "message_cap", plan: "starter" });
    const selfHosted = await business("self_hosted");
    await expect(admit(selfHosted, await chat(selfHosted, 60))).resolves.toMatchObject({ allowed: true });
  });

  it("stops a Free business's chat replies once they cost $1 of AI this month", async () => {
    const businessId = await business("free_cloud");
    const conversationId = await chat(businessId, 1);
    await replyCost(businessId, 0.6);
    await replyCost(businessId, 0.39);
    // Other AI work and last month's replies don't count.
    await replyCost(businessId, 5, { operation: "voice.delegation" });
    await replyCost(businessId, 5, { occurredAt: new Date(Date.UTC(2020, 0, 15)) });
    expect(Math.round(await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => await readWidgetChatAiSpendCentsInTransaction(tx, { businessId })))).toBe(99);
    await expect(admit(businessId, conversationId)).resolves.toMatchObject({ allowed: true });
    await expect(canStartWidgetChat(context, { businessId })).resolves.toMatchObject({ allowed: true });
    await replyCost(businessId, 0.01);
    await expect(admit(businessId, conversationId)).resolves.toMatchObject({ allowed: false, reason: "ai_spend_cap", plan: "free_cloud" });
    await expect(canStartWidgetChat(context, { businessId })).resolves.toMatchObject({ allowed: false, reason: "ai_spend_cap" });
    // A chat the team answers costs no AI, so it goes on.
    await expect(admit(businessId, conversationId, false)).resolves.toMatchObject({ allowed: true });
  });

  it("puts no AI spend cap on a paid plan", async () => {
    const businessId = await business("starter");
    await replyCost(businessId, 40);
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
  });

  it("counts a conversation once against the 50 a month on Free, and refuses a new one past them", async () => {
    const businessId = await business("free_cloud");
    await usedChats(businessId, 49);
    const last = await chat(businessId);
    await expect(admit(businessId, last)).resolves.toMatchObject({ allowed: true });
    // The same conversation's next message reserves nothing more.
    await appendMessage(context, { businessId, conversationId: last, body: "Hello", direction: "inbound", channel: "web_chat" });
    await expect(admit(businessId, last)).resolves.toMatchObject({ allowed: true });
    expect((await reservations(businessId)).filter((key) => key === `chat:${last}`)).toHaveLength(1);
    await expect(canStartWidgetChat(context, { businessId })).resolves.toMatchObject({ allowed: false, reason: "chat_allowance", plan: "free_cloud" });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: false, reason: "chat_allowance" });
  });

  it("reserves nothing for a conversation the team answers", async () => {
    const businessId = await business("free_cloud");
    await expect(admit(businessId, await chat(businessId), false)).resolves.toMatchObject({ allowed: true });
    expect(await reservations(businessId)).toEqual([]);
  });

  it("records a refusal as billing.website_chat_refused, with its reason and never the visitor", async () => {
    const businessId = await business("free_cloud");
    await recordWidgetChatRefusal(context, { businessId, plan: "free_cloud", reason: "message_cap" });
    const events = await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "billing.website_chat_refused")));
    expect(events.map((event) => event.properties)).toEqual([expect.objectContaining({ plan: "free_cloud", reason: "message_cap" })]);
  });

  it("tells a Starter business's owners and admins once, when the month reaches its 500 conversations, and answers the 501st", async () => {
    const businessId = await business("starter");
    const owner = await member(businessId, "business_owner");
    const admin1 = await member(businessId, "business_admin");
    await member(businessId, "business_admin", { emailsOff: true });
    await member(businessId, "viewer");
    await usedChats(businessId, 499, { plan: "starter" });
    expect((await warnings(businessId)).bell).toEqual([]);
    // The 500th conversation reaches the allowance.
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    const first = await warnings(businessId);
    expect(first.bell).toEqual([expect.objectContaining({ params: { included: 500 } })]);
    // Owners and admins with alert emails on, in their language, with the plans as the link. Not a viewer.
    expect(first.emails.map((email) => email.to).sort()).toEqual([owner.email, admin1.email].sort());
    expect(first.emails[0]!.variables).toMatchObject({ included: "500", url: expect.stringMatching(/\/workspace\/billing$/) });
    expect(first.events.map((event) => event.properties)).toEqual([expect.objectContaining({ plan: "starter", included: 500 })]);
    // The 501st goes through, and nothing more goes out this month.
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    const after = await warnings(businessId);
    expect({ bell: after.bell.length, emails: after.emails.length, events: after.events.length }).toEqual({ bell: 1, emails: 2, events: 1 });
  });

  it("tells a business again in a new month", async () => {
    const businessId = await business("starter");
    await member(businessId, "business_owner");
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2, 12));
    await usedChats(businessId, 500, { plan: "starter" });
    await usedChats(businessId, 500, { plan: "starter", periodKey: periodKeyFor(next) });
    await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => await reserveTextReplyUsageInTransaction(tx, { businessId, conversationId: randomUUID(), now }));
    await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => await reserveTextReplyUsageInTransaction(tx, { businessId, conversationId: randomUUID(), now: next }));
    const sent = await warnings(businessId);
    expect(sent.bell.map((row) => row.dedupeKey).sort()).toEqual([`conversations_used:${periodKeyFor(now)}:500`, `conversations_used:${periodKeyFor(next)}:500`].sort());
    expect(sent.emails).toHaveLength(2);
    expect(sent.events).toHaveLength(2);
  });

  it("refuses a Starter business's 1,001st conversation of the month", async () => {
    const businessId = await business("starter");
    await usedChats(businessId, 999, { plan: "starter" });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    await expect(canStartWidgetChat(context, { businessId })).resolves.toMatchObject({ allowed: false, reason: "chat_allowance", plan: "starter" });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: false, reason: "chat_allowance" });
  });

  it("tells an Enterprise business at 10,000 conversations and refuses its 20,001st", async () => {
    const businessId = await business("enterprise");
    await member(businessId, "business_owner");
    await usedChatsAtOnce(businessId, 9_999, "enterprise");
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    expect((await warnings(businessId)).bell).toEqual([expect.objectContaining({ params: { included: 10_000 } })]);
    await usedChatsAtOnce(businessId, 9_999, "enterprise");
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: false, reason: "chat_allowance", plan: "enterprise" });
  });

  it("sends Free nothing at its 50, where its conversations stop", async () => {
    const businessId = await business("free_cloud");
    await member(businessId, "business_owner");
    await usedChats(businessId, 49);
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: true });
    await expect(admit(businessId, await chat(businessId))).resolves.toMatchObject({ allowed: false, reason: "chat_allowance" });
    expect(await warnings(businessId)).toEqual({ bell: [], emails: [], events: [] });
  });
});
