import { NextResponse } from "next/server";

import { withBusinessTransaction } from "@lobbystack/db";
import { businessHasPhoneNumber, getCachedBusinessSnapshot, loadEntitlement, snapshotForAgent } from "@lobbystack/domain";

import { asApiResponse } from "@/lib/api-helpers";
import { browserCallAllowedForRequest } from "@/lib/browser-call-country";
import { createWorkerDomainContext } from "@/lib/domain-context";
import { resolveWidgetSessionAccess } from "@/lib/widget-access";
import { requestIpHash } from "@/lib/widget-keys";
import { enforceWidgetRateLimits } from "@/lib/widget-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const access = await resolveWidgetSessionAccess(request);
    if (!access.ok) return access.response;
    const { session } = access;
    const visitorId = session.visitorId ?? "";
    const rate = await enforceWidgetRateLimits({ businessId: session.businessId, widgetKeyId: session.widgetKeyId, ...(visitorId ? { visitorId } : {}), ...(requestIpHash(request) ? { ipHash: requestIpHash(request) } : {}), operation: "config" });
    if (!rate.allowed) return NextResponse.json({ error: "Rate limit reached.", code: rate.code }, { status: rate.status });

    // The session request already saved the visitor and the key's last use.
    // The response says nothing about the plan or what's left of it: anyone can read it.
    const context = createWorkerDomainContext();
    const snapshot = await getCachedBusinessSnapshot(context, { businessId: session.businessId });

    // Only for what the widget shows, so this public route never refreshes a snapshot.
    const agentSnapshot = snapshot && (snapshotForAgent(snapshot, session.agentId) ?? snapshot);
    // True only for direct free-tier businesses (never paid, self-hosted, or white-label partner businesses).
    const showBranding = await withBusinessTransaction(context.db, { businessId: session.businessId, actorType: "worker" }, async (tx) => {
      const entitlement = await loadEntitlement(tx, session.businessId);
      return entitlement.source === "plan" && !entitlement.live;
    });

    return NextResponse.json({
      key: session.widgetKeyId,
      business: { id: session.businessId, name: session.businessName, defaultLocale: session.defaultLocale },
      config: session.config,
      greeting: session.config.greeting ?? agentSnapshot?.greeting ?? undefined,
      snapshotPresent: snapshot !== null,
      businessSlug: session.businessSlug,
      // LobbyStack's own chat offers its call only where the landing demo would.
      voiceEnabled: snapshot !== null && businessHasPhoneNumber(snapshot) && browserCallAllowedForRequest(request, session.hostSiteWidget ? "host_site_widget" : null).allowed,
      showBranding,
    });
  } catch (error) {
    return asApiResponse(error);
  }
}
