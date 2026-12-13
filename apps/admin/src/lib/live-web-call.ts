import { createHmac, timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";

import { widgetKeys, withBusinessTransaction } from "@lobbystack/db";
import { activeAgentExistsInTransaction, bearerToken, businessShowsOnBrand } from "@lobbystack/domain";
import { DASHBOARD_TEST_CALL_WIDGET_ID, PROSPECT_DEMO_WIDGET_ID, WIDGET_VOICE_ID, type RuntimeLocale } from "@lobbystack/shared";

import { getWorkerDatabase } from "./api-helpers";
import { isHostSiteWidgetKeyHash } from "./browser-call-country";
import { requireOperator } from "./operator-request";
import { resolveWebVoiceAccess } from "./prospect-demo";
import { requestBrandScope, trustedRequestOrigins } from "./request-brand";
import { isAllowedWidgetOrigin, normalizeOrigin, verifyWidgetSessionToken } from "./widget-keys";

function endTokenSecret(): string {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!secret) throw new Error("INTERNAL_SERVICE_SECRET is required to sign browser call end tokens.");
  return secret;
}

/**
 * Lets the browser that started a call end it before its audio channel opens.
 * Only the start response carries it, so knowing a session ID isn't enough.
 */
export function liveSessionEndToken(sessionId: string): string {
  return createHmac("sha256", endTokenSecret()).update(`live-session-end:${sessionId}`).digest("base64url");
}

export function verifyLiveSessionEndToken(sessionId: string, token: string): boolean {
  const expected = Buffer.from(liveSessionEndToken(sessionId));
  const presented = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Everything a browser can send to start a GPT-Live call. */
export type LiveWebCallRequest = {
  sdp: string;
  widgetId: string;
  businessSlug?: string;
  visitorId?: string;
  pageUrl?: string;
  prospectDemoToken?: string;
  /** The agent a dashboard test call answers as. No other caller chooses its agent. */
  agentId?: string;
  /** The language the landing site's demo visitor picked. No other caller chooses its language. */
  language?: RuntimeLocale;
};

/** Who is calling, and on whose behalf. Decides billing, limits and tools. */
export type LiveWebCallAccess = {
  businessId: string;
  /** The agent the call answers as. Absent means the default agent. */
  agentId?: string;
  /** The page the call starts from; rate limits count per origin. */
  origin: string;
  widgetId: string;
  visitorId?: string;
  dashboardTestCall: boolean;
  prospectDemoId?: string;
  /**
   * Whether the call counts against the business's minutes. Only the host's
   * own prospect demos don't: a partner's demo is one of its businesses, and
   * its calls count like theirs.
   */
  billable: boolean;
  /**
   * The landing site's demo business. Its visitors try the product rather
   * than call a customer, so the plan's limit on calls at once doesn't apply.
   */
  publicDemo?: boolean;
  /** LobbyStack's own chat on lobbystack.com, whose calls follow the landing demo's country rule. */
  hostSiteWidget?: boolean;
};

export type LiveWebCallDenied = { status: number; code: string };


export const LIVE_WEB_CALL_WIDGET_IDS = [DASHBOARD_TEST_CALL_WIDGET_ID, PROSPECT_DEMO_WIDGET_ID, WIDGET_VOICE_ID, "lobbystack-landing"] as const;

function allowedPublicOrigins(): string[] {
  return (process.env.WEB_CALL_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean).map(normalizeOrigin);
}

/** CORS for the landing site's demo call, which runs on another origin. */
export function publicCallCorsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !allowedPublicOrigins().includes(normalizeOrigin(origin))) return {};
  return {
    "access-control-allow-origin": normalizeOrigin(origin),
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600",
    vary: "origin",
  };
}

/**
 * Works out who may start this call. Four kinds of caller are accepted:
 * an operator's dashboard test call (their login), the website widget (its
 * session token and the embedding page's origin), a prospect demo (its demo
 * token), and the landing site's public demo business (an allowed origin).
 */
export async function resolveLiveWebCallAccess(request: Request, body: LiveWebCallRequest): Promise<LiveWebCallAccess | LiveWebCallDenied> {
  // The dashboard's own origins: the configured ones on the host's domain, or
  // a partner's host once the proxy resolved it. Behind a proxy the request
  // URL can carry an internal host, and an origin derived from the request
  // would also let a DNS-rebinding page pass, so neither counts.
  const trusted = trustedRequestOrigins(request.headers);
  const appOrigin = trusted[0] ?? new URL(request.url).origin;

  if (body.widgetId === DASHBOARD_TEST_CALL_WIDGET_ID) {
    // /api/voice is exempt from the CSRF middleware for the landing demo, so a
    // cookie-authenticated test call checks its origin here.
    const origin = request.headers.get("origin");
    const callerOrigin = origin ? normalizeOrigin(origin) : undefined;
    if (!callerOrigin || !trusted.includes(callerOrigin)) return { status: 403, code: "origin_denied" };
    const { businessId, transaction } = await requireOperator(request);
    const agentId = body.agentId;
    const agentFound = await transaction(async (tx) => agentId ? await activeAgentExistsInTransaction(tx, { businessId, agentId }) : undefined, { minimumRole: "business_admin" });
    if (agentId && !agentFound) return { status: 404, code: "agent_not_found" };
    // Rate limits count per origin, so record the trusted origin the call came from.
    return { businessId, origin: callerOrigin, widgetId: body.widgetId, dashboardTestCall: true, billable: true, ...(agentId ? { agentId } : {}), ...(body.visitorId ? { visitorId: body.visitorId } : {}) };
  }

  const bearer = bearerToken(request.headers.get("authorization"));
  if (bearer) {
    const token = verifyWidgetSessionToken(bearer);
    const parentOrigin = request.headers.get("x-widget-parent-origin");
    if (!token || !parentOrigin || token.origin !== normalizeOrigin(parentOrigin) || (body.visitorId && token.visitorId !== body.visitorId)) return { status: 403, code: "widget_session_invalid" };
    const key = await withBusinessTransaction(getWorkerDatabase().db, { businessId: token.businessId, actorType: "worker" }, async (tx) => (await tx.select({ status: widgetKeys.status, allowedOrigins: widgetKeys.allowedOrigins, agentId: widgetKeys.agentId, keyHash: widgetKeys.keyHash }).from(widgetKeys).where(eq(widgetKeys.id, token.widgetKeyId)).limit(1))[0]);
    if (!key || key.status !== "active" || !isAllowedWidgetOrigin(token.origin, key.allowedOrigins, { allowAdminOrigin: false, allowLocalhost: false })) return { status: 403, code: "widget_origin_denied" };
    return { businessId: token.businessId, ...(key.agentId ? { agentId: key.agentId } : {}), origin: token.origin, widgetId: WIDGET_VOICE_ID, visitorId: token.visitorId, dashboardTestCall: false, billable: true, ...(isHostSiteWidgetKeyHash(key.keyHash) ? { hostSiteWidget: true } : {}) };
  }

  if (body.prospectDemoToken && body.businessSlug) {
    const access = await resolveWebVoiceAccess({ businessSlug: body.businessSlug, prospectDemoToken: body.prospectDemoToken });
    if (!access.allowed) return { status: access.status, code: access.reason };
    if (access.mode !== "prospect_demo") return { status: 403, code: "invalid" };
    // A demo shows only on its own brand's domains, as its preview does.
    if (!businessShowsOnBrand(access.partnerId, requestBrandScope(request.headers))) return { status: 403, code: "invalid" };
    return { businessId: access.businessId, origin: appOrigin, widgetId: PROSPECT_DEMO_WIDGET_ID, prospectDemoId: access.prospectDemoId, dashboardTestCall: false, billable: Boolean(access.partnerId), ...(body.visitorId ? { visitorId: body.visitorId } : {}) };
  }

  const publicSlug = process.env.WEB_CALL_PUBLIC_BUSINESS_SLUG;
  const origin = request.headers.get("origin");
  if (publicSlug && body.businessSlug === publicSlug && origin && allowedPublicOrigins().includes(normalizeOrigin(origin))) {
    const access = await resolveWebVoiceAccess({ businessSlug: publicSlug });
    if (!access.allowed) return { status: access.status, code: access.reason };
    return { businessId: access.businessId, origin: normalizeOrigin(origin), widgetId: body.widgetId, dashboardTestCall: false, billable: true, publicDemo: true, ...(body.visitorId ? { visitorId: body.visitorId } : {}) };
  }

  return { status: 403, code: "web_voice_authorization_required" };
}
