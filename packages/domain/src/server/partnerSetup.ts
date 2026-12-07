import { and, eq, isNull, sql } from "drizzle-orm";

import { partnerPackages, partners, partnerStripeAccounts, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { partnerFeatures, partnerStripeStatus, type PartnerRole } from "@lobbystack/shared";

import { AuthorizationError } from "../authz";
import type { DomainContext } from "./context";
import { loadPartnerTierInTransaction } from "./partnerBilling";
import { partnerActorRole, partnerRls } from "./partnerActors";
import type { PartnerActor } from "./partners";

// The partner console's setup guide: what a new partner does first, in
// order. Each step's progress comes from what the partner already set up,
// whether in the console, through the API or with the CLI, so a step checks
// itself off however it got done. Only the steps someone skipped are stored,
// on the partner, so the whole team shares them (migration 0248). Owners and
// admins see the guide and skip its steps; members set nothing up, so they
// get none.

/** Every step, in the order the guide lists them. */
export const PARTNER_SETUP_STEP_IDS = ["brand", "demo", "payments", "package", "business", "tier"] as const;
export type PartnerSetupStepId = (typeof PARTNER_SETUP_STEP_IDS)[number];

/** A step reads complete once it's done, even if someone skipped it first. */
export type PartnerSetupStepStatus = "complete" | "skipped" | "needs setup";

export type PartnerSetupGuide = {
  /** The steps the actor's guide lists, in order. Empty for a member. */
  steps: Array<{ id: PartnerSetupStepId; status: PartnerSetupStepStatus }>;
  skippedSteps: PartnerSetupStepId[];
  /** Whether the owner of one of the partner's businesses accepted their invitation. */
  ownerJoined: boolean;
};

export function isPartnerSetupStepId(value: unknown): value is PartnerSetupStepId {
  return typeof value === "string" && (PARTNER_SETUP_STEP_IDS as readonly string[]).includes(value);
}

/**
 * The steps a person's guide lists. Members get none. Only owners connect
 * Stripe and buy a tier, and only where the deployment has Stripe Connect
 * and bills tiers. Admins make packages too, so they see that step once an
 * owner connected Stripe.
 */
export function partnerSetupStepIds(input: { role: PartnerRole; stripeConnect: boolean; stripeConnected: boolean; tierBilling: boolean }): PartnerSetupStepId[] {
  if (input.role === "member") return [];
  const owner = input.role === "owner";
  return PARTNER_SETUP_STEP_IDS.filter((id) => {
    if (id === "payments") return owner && input.stripeConnect;
    if (id === "package") return input.stripeConnect && (owner || input.stripeConnected);
    if (id === "tier") return owner && input.tierBilling;
    return true;
  });
}

/** The partner's skipped steps, dropping any id a later version no longer has. */
function skippedOf(stored: unknown): PartnerSetupStepId[] {
  return Array.isArray(stored) ? stored.filter(isPartnerSetupStepId) : [];
}

async function readGuide(tx: DatabaseTransaction, context: DomainContext, actor: PartnerActor): Promise<PartnerSetupGuide> {
  const role = await partnerActorRole(tx, actor);
  const [partner] = await tx.select({ logoVersion: partners.logoVersion, color: partners.brandColor, skipped: partners.setupGuideSkippedSteps }).from(partners).where(eq(partners.id, actor.partnerId)).limit(1);
  if (!partner) throw Object.assign(new Error("Partner not found."), { status: 404, code: "partner_not_found" });
  const skippedSteps = skippedOf(partner.skipped);
  if (role === "member") return { steps: [], skippedSteps, ownerJoined: false };

  const stripeConnect = Boolean(context.stripeConnect);
  const [account] = stripeConnect ? await tx.select().from(partnerStripeAccounts).where(eq(partnerStripeAccounts.partnerId, actor.partnerId)).limit(1) : [];
  const stripeConnected = partnerStripeStatus(account ?? null) === "active";
  const tierBilling = partnerFeatures(process.env).tierBilling;
  const ids = partnerSetupStepIds({ role, stripeConnect, stripeConnected, tierBilling });

  const [sellable] = ids.includes("package")
    ? await tx.select({ id: partnerPackages.id }).from(partnerPackages).where(and(eq(partnerPackages.partnerId, actor.partnerId), isNull(partnerPackages.archivedAt))).limit(1)
    : [];
  // The partner's people aren't on its businesses' teams, so these functions answer instead of RLS, as on the Businesses and Demos pages.
  const demos = await tx.execute<{ businessId: string; status: string }>(sql`select business_id as "businessId", status from app.list_partner_prospect_demos(${actor.partnerId}::uuid)`);
  const unclaimedDemos = new Set(demos.rows.filter((demo) => demo.status !== "claimed").map((demo) => demo.businessId));
  const listed = await tx.execute<{ businessId: string; ownerEmail: string | null }>(sql`select business_id as "businessId", owner_email as "ownerEmail" from app.list_partner_businesses(${actor.partnerId}::uuid)`);
  const clients = listed.rows.filter((row) => !unclaimedDemos.has(row.businessId));
  const tier = ids.includes("tier") ? (await loadPartnerTierInTransaction(tx, actor.partnerId)).tier : "free";

  const done: Record<PartnerSetupStepId, boolean> = {
    brand: Boolean(partner.logoVersion || partner.color),
    demo: demos.rows.length > 0,
    payments: stripeConnected,
    package: Boolean(sellable),
    business: clients.length > 0,
    tier: tier !== "free",
  };
  return {
    steps: ids.map((id) => ({ id, status: done[id] ? "complete" : skippedSteps.includes(id) ? "skipped" : "needs setup" })),
    skippedSteps,
    ownerJoined: clients.some((client) => client.ownerEmail !== null),
  };
}

/** The console's setup guide for the person: its steps and how far the partner got. Anyone on the team can read it; a member's lists no steps. */
export async function getPartnerSetupGuide(context: DomainContext, actor: PartnerActor): Promise<PartnerSetupGuide> {
  return await withBusinessTransaction(context.db, { ...partnerRls(actor), actorType: "operator" }, async (tx) => await readGuide(tx, context, actor));
}

/**
 * Skips steps of the guide for the whole team, or brings them back. Only
 * owners and admins can, the roles that set the partner up. Returns the guide
 * as it reads afterwards.
 */
export async function setPartnerSetupStepsSkipped(context: DomainContext, actor: PartnerActor, input: { stepIds: unknown; skipped: unknown }): Promise<PartnerSetupGuide> {
  const { stepIds, skipped } = input;
  if (!Array.isArray(stepIds) || stepIds.length === 0 || !stepIds.every(isPartnerSetupStepId) || typeof skipped !== "boolean") {
    throw Object.assign(new Error(`Send stepIds, from ${PARTNER_SETUP_STEP_IDS.join(", ")}, and skipped as true or false.`), { status: 400, code: "invalid_request" });
  }
  return await withBusinessTransaction(context.db, { ...partnerRls(actor), actorType: "operator" }, async (tx) => {
    if (await partnerActorRole(tx, actor) === "member") throw new AuthorizationError("Only owners and admins can change the partner's setup guide.");
    const [current] = await tx.select({ skipped: partners.setupGuideSkippedSteps }).from(partners).where(eq(partners.id, actor.partnerId)).limit(1).for("update");
    if (!current) throw Object.assign(new Error("Partner not found."), { status: 404, code: "partner_not_found" });
    const before = skippedOf(current.skipped);
    const after = skipped ? [...new Set([...before, ...stepIds])] : before.filter((id) => !stepIds.includes(id));
    if (after.length !== before.length) {
      const saved = await tx.update(partners).set({ setupGuideSkippedSteps: after, updatedAt: new Date() }).where(eq(partners.id, actor.partnerId)).returning({ id: partners.id });
      // The role was just read, so nothing changed only when row-level security refused it.
      if (saved.length === 0) throw new AuthorizationError("Only owners and admins can change the partner's setup guide.");
    }
    return await readGuide(tx, context, actor);
  });
}
