import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { readAgentSettingsChange, requireActiveAgentInTransaction, saveAgentSettingsInTransaction, staffFirstBlockInTransaction, updateBusinessInTransaction, withBusinessProfile } from "@lobbystack/domain";
import { agents, businesses, defaultAgentOf, inOrder, phoneNumbers } from "@lobbystack/db";
import { isUuid, normalizeRuntimeLocale } from "@lobbystack/shared";
import { jsonError } from "@/lib/api-helpers";
import { operatorRoute } from "@/lib/operator-request";

export const dynamic = "force-dynamic";

// With ?agentId=, that active agent's settings and staff-first block; without it, the default agent's.
export const GET = operatorRoute(async ({ request, businessId, transaction }) => {
  const agentId = new URL(request.url).searchParams.get("agentId");
  if (agentId !== null && !isUuid(agentId)) return jsonError("agentId must be a UUID.", 400, "invalid_request");
  return NextResponse.json(await transaction(async (tx) => {
    const agent = agentId ? await requireActiveAgentInTransaction(tx, businessId, agentId) : undefined;
    const staffFirstBlock = await staffFirstBlockInTransaction(tx, businessId, agent?.id);
    const [business, profile, activeNumbers] = await inOrder([
      () => tx.select({ id: businesses.id, name: businesses.name, timezone: businesses.timezone, defaultLocale: businesses.defaultLocale, teamLocale: businesses.teamLocale, currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId)).limit(1),
      () => agent ? [agent] : tx.select().from(agents).where(defaultAgentOf(businessId)).limit(1),
      () => tx.select({ forwardedFrom: phoneNumbers.forwardedFromE164 }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.status, "active"), ...(agent ? [eq(phoneNumbers.agentId, agent.id)] : []))),
    ]);
    const forwardedFromNumbers = [...new Set(activeNumbers.flatMap((row) => row.forwardedFrom ? [row.forwardedFrom] : []))];
    // The agent's settings carry the business profile (its summary columns), which every agent shares.
    return { business: business[0] ?? null, profile: profile[0] ? await withBusinessProfile(tx, profile[0]) : null, staffFirstBlock, forwardedFromNumbers };
  }));
});

export const PATCH = operatorRoute(async ({ businessId, body, transaction }) => NextResponse.json(await transaction(async (tx) => {
  // The field rules live in the domain, which the v1 API shares.
  const { name, patch, locale, teamLocale, timezone, currency, regenerateSummary } = readAgentSettingsChange(body);

  const business = (await tx.select({ name: businesses.name, defaultLocale: businesses.defaultLocale }).from(businesses).where(eq(businesses.id, businessId)).limit(1))[0];
  if (!business) throw jsonError("Business not found.", 404);
  const previousLocale = normalizeRuntimeLocale(business.defaultLocale);

  // Opening hours keep their clock times in a new zone; booked appointments keep theirs.
  if (locale !== undefined || teamLocale !== undefined || timezone !== undefined || currency !== undefined) {
    await updateBusinessInTransaction(tx, { businessId, ...(locale !== undefined ? { defaultLocale: locale } : {}), ...(teamLocale !== undefined ? { teamLocale } : {}), ...(timezone !== undefined ? { timezone } : {}), ...(currency !== undefined ? { currency } : {}) });
  }

  const profile = await saveAgentSettingsInTransaction(tx, { businessId, businessName: business.name, locale: locale ?? previousLocale, name, patch, regenerateSummary });
  if (!profile) throw jsonError("Agent profile could not be saved.", 500);
  return { profile };
}, { minimumRole: "business_admin" })));
