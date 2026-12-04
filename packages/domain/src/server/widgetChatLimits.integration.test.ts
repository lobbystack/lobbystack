import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { billingAccounts, billingUsageEvents, businesses, createDatabaseClient, productEvents, unitEconomicsEvents, withBusinessTransaction } from "@lobbystack/db";

import { appendMessage, getOrCreateWidgetConversation } from "./conversations";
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
const roleUrl = (role: string) => {
  const withRole = new URL(testUrl!);
  withRole.searchParams.set("options", `-c role=${role}`);
  return withRole.toString();
};
const admin = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
const worker = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: roleUrl("lobbystack_worker") }) : undefined;
const context = { db: worker?.db as NonNullable<typeof worker>["db"] };
const created: string[] = [];
afterAll(async () => {
  if (created.length) await admin?.db.delete(businesses).where(inArray(businesses.id, created));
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

async function usedChats(businessId: string, count: number) {
  await admin!.db.insert(billingUsageEvents).values(Array.from({ length: count }, () => ({ businessId, periodKey: periodKeyFor(), sourceKey: `chat:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: 1, isFinal: true, planAtRecordTime: "free_cloud", syncStatus: "skipped" })));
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
});
