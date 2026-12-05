import { NextResponse } from "next/server";

import { loadWidgetChatLimits, registerWidgetVisitor } from "@lobbystack/domain";
import { widgetSessionRequestSchema, widgetSessionResponseSchema } from "@lobbystack/shared";
import { readJson } from "@/lib/api-helpers";
import { createWorkerDomainContext } from "@/lib/domain-context";
import { trustedClientIp } from "@/lib/trusted-client-ip";
import { verifyTurnstile } from "@/lib/turnstile";
import { createWidgetSessionToken, requestIpHash, touchWidgetKeyLastUsed, verifyWidgetSessionToken } from "@/lib/widget-keys";
import { enforceWidgetRateLimits } from "@/lib/widget-policy";
import { resolveWidgetAccess } from "@/lib/widget-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return origin ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS", "cache-control": "no-store", vary: "Origin" } : { "cache-control": "no-store" };
}

/** Whether the request renews a live session the widget issued to this visitor on this website. */
function renewsSession(token: string | undefined, expected: { businessId: string; widgetKeyId: string; visitorId: string; origin: string }): boolean {
  const current = token ? verifyWidgetSessionToken(token) : null;
  return current !== null && current.businessId === expected.businessId && current.widgetKeyId === expected.widgetKeyId && current.visitorId === expected.visitorId && current.origin === expected.origin;
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

export async function POST(request: Request) {
  try {
    const parsed = widgetSessionRequestSchema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "widgetKey and visitorId are required.", code: "widget_session_input_invalid" }, { status: 400, headers: corsHeaders(request) });
    if (!request.headers.get("origin")) return NextResponse.json({ error: "A browser origin is required to create a widget session.", code: "widget_origin_required" }, { status: 403 });
    const { widgetKey, visitorId, challengeToken, sessionToken } = parsed.data;
    const access = await resolveWidgetAccess(request, widgetKey, { requireOrigin: true, strictOrigin: true });
    if (!access.ok) {
      // The loader reads the code (such as widget_origin_denied) to show the right message.
      for (const [name, value] of Object.entries(corsHeaders(request))) access.response.headers.set(name, value);
      return access.response;
    }
    const { businessId, widgetKeyId } = access.session;
    const origin = access.session.origin!;
    const context = createWorkerDomainContext();
    const limits = await loadWidgetChatLimits(context, { businessId });
    const allowance = await enforceWidgetRateLimits({ businessId, widgetKeyId, visitorId, ipHash: requestIpHash(request), operation: "session", tier: limits.rateTier });
    if (!allowance.allowed) return NextResponse.json({ error: "Widget session limit reached.", code: allowance.code }, { status: allowance.status, headers: corsHeaders(request) });
    // The visitor id is the browser's choice, so on a free plan each new one
    // costs a solved bot check. Renewing a live session for the same visitor doesn't.
    if (limits.challengeRequired && !renewsSession(sessionToken, { businessId, widgetKeyId, visitorId, origin })) {
      const remoteIp = trustedClientIp(request);
      const solved = await verifyTurnstile({ token: challengeToken, ...(remoteIp ? { remoteIp } : {}) }).then(() => true, () => false);
      if (!solved) return NextResponse.json({ error: "A security check is required.", code: "widget_challenge_required" }, { status: 403, headers: corsHeaders(request) });
    }
    // The visitor and the key's last use are saved once per session, here,
    // rather than by each request the chat makes with it.
    await Promise.all([
      registerWidgetVisitor(context, { businessId, visitorId, metadata: { userAgent: request.headers.get("user-agent") ?? undefined, pageUrl: origin } }),
      touchWidgetKeyLastUsed({ businessId, widgetKeyId }),
    ]);
    const token = createWidgetSessionToken({ widgetKeyId, businessId, visitorId, origin });
    return NextResponse.json(widgetSessionResponseSchema.parse({ token: token.token, expiresAt: token.expiresAt, visitorId }), { headers: corsHeaders(request) });
  } catch (error) {
    if (error instanceof Response) {
      return error;
    }
    return NextResponse.json({ error: "The widget session could not be created.", code: "widget_session_failed" }, { status: 500, headers: corsHeaders(request) });
  }
}
