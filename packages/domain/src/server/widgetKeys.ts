import { createHash, randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { agents, defaultAgentIdOf, widgetKeys, type DatabaseTransaction } from "@lobbystack/db";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { recordProductEventInTransaction } from "./productEvents";

// Website chat widget keys. A key is public, since the widget's script tag
// carries it. Its hash finds the business, and the key itself is kept so the
// dashboard can show the script tag again.

export type WidgetKeyRow = typeof widgetKeys.$inferSelect;
export type WidgetKeyStatus = "active" | "disabled" | "revoked";
/** Where a key was made: the dashboard's widget page or the public API. */
export type WidgetKeySource = "dashboard" | "api";
export type WidgetKeyPatch = { label?: string | null; allowedOrigins?: string[]; config?: Record<string, unknown>; status?: WidgetKeyStatus };

export function hashWidgetKey(key: string): string {
  return createHash("sha256").update(key.trim()).digest("hex");
}

/**
 * Creates a widget key and returns it with the key itself. It answers as
 * `agentId`, or as the default agent without one. The product event commits
 * with the key.
 */
export async function insertWidgetKeyInTransaction(tx: DatabaseTransaction, input: { businessId: string; agentId?: string | undefined; label?: string | undefined; allowedOrigins: string[]; config: Record<string, unknown>; source: WidgetKeySource }): Promise<{ row: WidgetKeyRow; key: string }> {
  const key = `wk_live_${randomBytes(24).toString("base64url")}`;
  const [row] = await tx.insert(widgetKeys).values({
    businessId: input.businessId,
    keyHash: hashWidgetKey(key),
    keyValue: key,
    agentId: input.agentId ?? defaultAgentIdOf(input.businessId),
    ...(input.label ? { label: input.label } : {}),
    allowedOrigins: input.allowedOrigins,
    config: input.config,
  }).returning();
  if (!row) throw new Error("A widget key could not be created.");
  const primaryAgent = input.agentId === undefined || (row.agentId !== null && (await tx.select({ isDefault: agents.isDefault }).from(agents).where(and(eq(agents.businessId, input.businessId), eq(agents.id, row.agentId))).limit(1))[0]?.isDefault === true);
  await recordProductEventInTransaction(tx, {
    name: "integration.widget_created",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    properties: { source: input.source, primaryAgent, allowedOriginCount: input.allowedOrigins.length },
  });
  return { row, key };
}

/** Changes the fields in the patch. Null when the business has no such key. */
export async function updateWidgetKeyInTransaction(tx: DatabaseTransaction, input: { businessId: string; widgetKeyId: string; patch: WidgetKeyPatch }): Promise<WidgetKeyRow | null> {
  const [row] = await tx.update(widgetKeys).set({ ...input.patch, updatedAt: new Date() }).where(and(eq(widgetKeys.id, input.widgetKeyId), eq(widgetKeys.businessId, input.businessId))).returning();
  return row ?? null;
}
