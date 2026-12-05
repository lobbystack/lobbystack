import { and, eq, sql } from "drizzle-orm";

import { messages, unitEconomicsEvents, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { widgetChatLimitsFor, type BillingPlanSlug, type WidgetChatLimits } from "@lobbystack/shared";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import type { DomainContext } from "./context";
import { readWidgetChatAllowanceInTransaction, reserveWidgetChatUsageInTransaction } from "./billing";
import { recordProductEventBestEffort } from "./productEvents";
import { loadBillingContext, periodKeyFor } from "./usage";

/** The operation the chat route records each website chat reply's AI cost under. */
export const WIDGET_CHAT_AI_OPERATION = "widget.chat";

/** Why a website chat message was refused. The visitor never learns which. */
export type WidgetChatRefusal = "message_cap" | "ai_spend_cap" | "chat_allowance";

export type WidgetChatAdmission = { allowed: true; plan: BillingPlanSlug; limits: WidgetChatLimits } | { allowed: false; reason: WidgetChatRefusal; plan: BillingPlanSlug; limits: WidgetChatLimits };

async function loadPlanLimitsInTransaction(tx: DatabaseTransaction, businessId: string): Promise<{ plan: BillingPlanSlug; limits: WidgetChatLimits }> {
  const { plan, entitlement } = await loadBillingContext(tx, businessId);
  return { plan, limits: widgetChatLimitsFor(plan, entitlement) };
}

export async function loadWidgetChatLimitsInTransaction(tx: DatabaseTransaction, businessId: string): Promise<WidgetChatLimits> {
  return (await loadPlanLimitsInTransaction(tx, businessId)).limits;
}

export async function loadWidgetChatLimits(context: DomainContext, input: { businessId: string }): Promise<WidgetChatLimits> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await loadWidgetChatLimitsInTransaction(tx, input.businessId));
}

/** What the business's website chat replies cost in AI this month, in US cents. */
export async function readWidgetChatAiSpendCentsInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<number> {
  const [row] = await tx
    .select({ usd: sql<number>`coalesce(sum(${unitEconomicsEvents.costUsd}), 0)::float8` })
    .from(unitEconomicsEvents)
    .where(and(eq(unitEconomicsEvents.businessId, input.businessId), eq(unitEconomicsEvents.monthKey, periodKeyFor(input.now)), eq(unitEconomicsEvents.operation, WIDGET_CHAT_AI_OPERATION)));
  return Number(row?.usd ?? 0) * 100;
}

async function visitorMessagesReachInTransaction(tx: DatabaseTransaction, input: { businessId: string; conversationId: string; count: number }): Promise<boolean> {
  if (input.count <= 0) return true;
  const rows = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.businessId, input.businessId), eq(messages.conversationId, input.conversationId), eq(messages.direction, "inbound")))
    .offset(input.count - 1)
    .limit(1);
  return rows.length > 0;
}

/**
 * Decides whether a visitor's new website chat message goes through, before
 * anything saves it. A conversation takes a set number of visitor messages.
 * One the agent answers also needs the month's AI spend under the plan's cap
 * and the conversation's place in the allowance, which it reserves on its
 * first message. A conversation the team has, `answeredByAgent` false, costs
 * no AI and reserves nothing. The cap counts messages already saved, so two
 * sent in the same instant can both take the last place; the visitor's rate
 * limits keep that to a message or two.
 */
export async function admitWidgetChatMessageInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; conversationId: string; answeredByAgent: boolean; now?: Date },
): Promise<WidgetChatAdmission> {
  const { plan, limits } = await loadPlanLimitsInTransaction(tx, input.businessId);
  const cap = limits.visitorMessagesPerConversation;
  if (cap !== null && await visitorMessagesReachInTransaction(tx, { businessId: input.businessId, conversationId: input.conversationId, count: cap })) return { allowed: false, reason: "message_cap", plan, limits };
  if (!input.answeredByAgent) return { allowed: true, plan, limits };
  const spendCap = limits.monthlyAiSpendCapCents;
  if (spendCap !== null && await readWidgetChatAiSpendCentsInTransaction(tx, { businessId: input.businessId, ...(input.now ? { now: input.now } : {}) }) >= spendCap) return { allowed: false, reason: "ai_spend_cap", plan, limits };
  const reservation = await reserveWidgetChatUsageInTransaction(tx, { businessId: input.businessId, conversationId: input.conversationId });
  if (!reservation.allowed) return { allowed: false, reason: "chat_allowance", plan, limits };
  return { allowed: true, plan, limits };
}

/**
 * Whether a visitor with no open chat may start one, checked without writing,
 * so a refused first message doesn't leave an empty chat in the inbox. The
 * first message's admission checks again and reserves.
 */
export async function canStartWidgetChat(context: DomainContext, input: { businessId: string }): Promise<WidgetChatAdmission> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const { plan, limits } = await loadPlanLimitsInTransaction(tx, input.businessId);
    const spendCap = limits.monthlyAiSpendCapCents;
    if (spendCap !== null && await readWidgetChatAiSpendCentsInTransaction(tx, { businessId: input.businessId }) >= spendCap) return { allowed: false, reason: "ai_spend_cap", plan, limits };
    if (!(await readWidgetChatAllowanceInTransaction(tx, { businessId: input.businessId })).allowed) return { allowed: false, reason: "chat_allowance", plan, limits };
    return { allowed: true, plan, limits };
  });
}

export async function admitWidgetChatMessage(
  context: DomainContext,
  input: { businessId: string; conversationId: string; answeredByAgent: boolean },
): Promise<WidgetChatAdmission> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await admitWidgetChatMessageInTransaction(tx, input));
}

/** Records a refused message as billing.website_chat_refused. Never throws: the visitor is waiting on the refusal. */
export async function recordWidgetChatRefusal(context: DomainContext, input: { businessId: string; plan: BillingPlanSlug; reason: WidgetChatRefusal }): Promise<void> {
  await recordProductEventBestEffort(context, {
    name: "billing.website_chat_refused",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: { plan: input.plan, reason: input.reason },
  });
}
