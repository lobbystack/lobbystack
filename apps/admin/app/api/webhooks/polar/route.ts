import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";

import { polarWebhookSchema } from "@lobbystack/contracts";
import { businesses, enqueueOutbox, providerEvents, withBusinessTransaction, withDispatcherTransaction } from "@lobbystack/db";
import { recordPartnerPolarEvent } from "@lobbystack/domain";
import type { SelfHostedSupportProduct } from "@lobbystack/shared";
import { verifyPolarWebhookSignature } from "@lobbystack/providers";
import { runAfterResponse } from "@/lib/after-response";
import { getAppDatabase, getDispatcherDatabase, getWorkerDatabase } from "@/lib/api-helpers";
import { deploymentEnvironment } from "@/lib/deployment-environment";
import { reportPolarWebhookError, type PolarWebhookErrorContext, type PolarWebhookUnresolvedReason } from "@/lib/error-reporting";
import { normalizePolarEvent } from "@/lib/polar-event";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function validSignature(body: string, headers: Headers): boolean {
  const secret = process.env.POLAR_WEBHOOK_SECRET;
  if (!secret) return false;
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signature = headers.get("webhook-signature");
  if (!id || !timestamp || !signature) return false;
  return verifyPolarWebhookSignature(body, {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  }, secret);
}

const ROUTE = "/api/webhooks/polar";

type UnresolvedReason = PolarWebhookUnresolvedReason;

/** A Polar webhook the route answered 200 without applying, so Polar won't send it again. */
class PolarWebhookUnresolvedError extends Error {
  constructor(readonly reason: UnresolvedReason) {
    super(`Polar webhook ignored: ${reason}`);
    this.name = "PolarWebhookUnresolvedError";
  }
}

// A webhook we cannot attribute to a business or a partner is dropped with a
// 200, which is correct for Polar but means it never retries, so the
// subscription never applies. It is not a product event: product_events rows
// need a business, and this has none. It goes to Error Tracking instead, one
// issue per reason, with only Polar's ids so the delivery can be found and
// replayed. The log line keeps the reference for whoever reads the logs.
function recordUnresolvedWebhook(
  input: { eventType: string; reason: UnresolvedReason; reference?: string; providerEventId: string; subscriptionId?: unknown },
): void {
  console.error(JSON.stringify({
    event: "ops.billing.webhook_unresolved",
    provider: "polar",
    eventType: input.eventType,
    reason: input.reason,
    ...(input.reference ? { [input.reason === "unknown_partner" ? "partnerReference" : "businessReference"]: input.reference } : {}),
  }));
  // Staging has its own endpoint on the live Polar organization, so it gets
  // every production subscription event and finds none of their businesses.
  // Its drops mean nothing, so it keeps the log line and sends no report. Any
  // other label reports, so a mislabeled production can't go quiet.
  if (deploymentEnvironment() === "staging") return;
  const context: PolarWebhookErrorContext = {
    operation: "polar_webhook.unresolved",
    route: ROUTE,
    method: "POST",
    provider: "polar",
    eventType: input.eventType,
    reason: input.reason,
    providerEventId: input.providerEventId,
    ...(typeof input.subscriptionId === "string" ? { subscriptionId: input.subscriptionId } : {}),
  };
  runAfterResponse(() => reportPolarWebhookError(new PolarWebhookUnresolvedError(input.reason), context));
}

// A self-hosted support plan sells to whoever pays at its checkout link, so
// no account learns of the sale. This line is how the team hears of one, once
// per subscription, to welcome the buyer and set up their support.
function recordSupportPlanPurchase(input: { plan: SelfHostedSupportProduct; subscriptionId?: unknown; customerId?: unknown }): void {
  console.info(JSON.stringify({
    event: "ops.billing.support_plan_purchased",
    provider: "polar",
    audience: input.plan.audience,
    tier: input.plan.tier,
    billingInterval: input.plan.billingInterval,
    ...(typeof input.subscriptionId === "string" ? { subscriptionId: input.subscriptionId } : {}),
    ...(typeof input.customerId === "string" ? { customerId: input.customerId } : {}),
  }));
}

export async function POST(request: Request) {
  // Known once the body parses, so a failure can name the delivery.
  let eventType: string | undefined;
  let providerEventId: string | undefined;
  try {
    const body = await request.text();
    if (!validSignature(body, request.headers)) return new NextResponse("Unauthorized", { status: 401 });
    // Standard Webhooks supplies the delivery ID in headers, not the JSON body.
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Invalid webhook." }, { status: 400 });
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return NextResponse.json({ error: "Invalid webhook." }, { status: 400 });
    const event = polarWebhookSchema.safeParse({ ...raw, id: request.headers.get("webhook-id") ?? raw.id });
    if (!event.success) return NextResponse.json({ error: "Invalid webhook." }, { status: 400 });
    eventType = event.data.type;
    providerEventId = event.data.id;
    const normalized = normalizePolarEvent(event.data.type, event.data.data);
    const subscriptionId = normalized.payload.subscriptionId;
    const { supportPlan } = normalized;
    if (supportPlan && event.data.type === "subscription.created") {
      recordSupportPlanPurchase({ plan: supportPlan, subscriptionId: normalized.payload.subscriptionId, customerId: normalized.payload.customerId });
    }
    // A support plan still routes to the account its customer names: the
    // account's own subscription may have moved to it in the portal, and
    // reconcile ends the hosted plan or tier then. A support plan that names no
    // account is an ordinary sale, so it isn't logged as unresolved.
    // A partner's tier: its events belong to no business, so they're stored for the partner.
    if (normalized.partnerId) {
      const outcome = await recordPartnerPolarEvent({ db: getAppDatabase().db }, { partnerId: normalized.partnerId, providerEventId: event.data.id, eventType: event.data.type, payload: normalized.payload });
      if (outcome === "unknown_partner") {
        if (!supportPlan) recordUnresolvedWebhook({ eventType: event.data.type, reason: "unknown_partner", reference: `partner:${normalized.partnerId}`, providerEventId: event.data.id, subscriptionId });
        return NextResponse.json({ accepted: true, ignored: true });
      }
      return NextResponse.json({ accepted: true, duplicate: outcome === "duplicate", eventId: event.data.id });
    }
    // Customers from before the PostgreSQL move still carry `business:<legacy id>`,
    // so legacy references resolve unless POLAR_ACCEPT_LEGACY_BUSINESS_IDS is
    // `false`. Staging's endpoint gets production's events from the shared Polar
    // organization, so staging resolves them only when the setting is `true`.
    const legacySetting = process.env.POLAR_ACCEPT_LEGACY_BUSINESS_IDS;
    const allowLegacyReference = legacySetting === "true" || (legacySetting !== "false" && deploymentEnvironment() !== "staging");
    const condition = normalized.businessId
      ? eq(businesses.id, normalized.businessId)
      : allowLegacyReference && normalized.businessReference
        ? eq(businesses.legacyConvexId, normalized.businessReference)
        : undefined;
    if (!condition) {
      // No reference the customer carries is a UUID, and this deployment doesn't
      // look up legacy ids (the setting is off, or this is staging). `legacy_reference` means only that a non-UUID
      // reference is left: usually a legacy id from before the PostgreSQL move,
      // but a malformed `partner:` reference or a foreign id lands here too.
      if (!supportPlan) recordUnresolvedWebhook({
        eventType: event.data.type,
        reason: normalized.businessReference ? "legacy_reference" : "no_reference",
        ...(normalized.businessReference ? { reference: normalized.businessReference } : {}),
        providerEventId: event.data.id,
        subscriptionId,
      });
      return NextResponse.json({ accepted: true, ignored: true });
    }
    const businessId = await withDispatcherTransaction(getDispatcherDatabase().db, async tx => {
      return (await tx.select({ id: businesses.id }).from(businesses).where(condition).limit(1))[0]?.id;
    });
    if (!businessId) {
      if (!supportPlan) recordUnresolvedWebhook({
        eventType: event.data.type,
        reason: "unknown_business",
        ...(normalized.businessReference ? { reference: normalized.businessReference } : {}),
        providerEventId: event.data.id,
        subscriptionId,
      });
      return NextResponse.json({ accepted: true, ignored: true });
    }
    const persist = async (tx: Parameters<Parameters<ReturnType<typeof getWorkerDatabase>["db"]["transaction"]>[0]>[0]) => {
      const [stored] = await tx.insert(providerEvents).values({ provider: "polar", providerEventId: event.data.id, eventType: event.data.type, businessId, payload: normalized.payload }).onConflictDoNothing().returning({ id: providerEvents.id });
      if (stored && businessId) {
        await enqueueOutbox(tx, { topic: "billing.reconcile", businessId, aggregateType: "provider_event", aggregateId: stored.id, dedupeKey: `provider-event:${event.data.id}:billing`, payload: { providerEventId: stored.id } });
      }
      return Boolean(stored);
    };
    const inserted = await withBusinessTransaction(getWorkerDatabase().db, { businessId, actorType: "worker" }, persist);
    return NextResponse.json({ accepted: true, duplicate: !inserted, eventId: event.data.id });
  } catch (error) {
    // Polar retries a 500, and disables the endpoint after ten events in a row
    // fail. That's as true of staging's endpoint, so this report goes out everywhere.
    const context: PolarWebhookErrorContext = {
      operation: "polar_webhook.failed",
      route: ROUTE,
      method: "POST",
      provider: "polar",
      ...(eventType ? { eventType } : {}),
      ...(providerEventId ? { providerEventId } : {}),
    };
    runAfterResponse(() => reportPolarWebhookError(error, context));
    return NextResponse.json({ error: "Webhook processing failed." }, { status: 500 });
  }
}
