import { NextResponse } from "next/server";

import { buildBrowserSessionConfig } from "@lobbystack/agent-core/live/session";
import { withCallLanguage } from "@lobbystack/agent-core/live/callLanguage";
import { businessHasPhoneNumber, checkWebCallRoom, recordBrowserCallRefused, finishLiveCall, getBusinessSnapshotForAgent, getWebVoiceBillingAllowance, recordProspectDemoCallError, recordProspectDemoCallStarted, recordVoiceSnapshotLoaded, startLiveWebCall } from "@lobbystack/domain";
import { isUuid, runtimeLocales, type RuntimeLocale } from "@lobbystack/shared";
import { asApiResponse, readJson } from "@/lib/api-helpers";
import { browserCallAllowedForRequest, coveredBrowserCall } from "@/lib/browser-call-country";
import { createWorkerDomainContext } from "@/lib/domain-context";
import { attachWorkerToLiveSession, endLiveBrowserSession, getLiveClient, requireLivePrototype } from "@/lib/live-prototype";
import { LIVE_WEB_CALL_WIDGET_IDS, liveSessionEndToken, publicCallCorsHeaders, resolveLiveWebCallAccess, type LiveWebCallRequest } from "@/lib/live-web-call";
import { requestIpHash } from "@/lib/widget-keys";
import { enforceWebVoiceRateLimits } from "@/lib/web-voice-policy";


const WEBRTC_CREATION_SECONDS = 15;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_SDP_BYTES = 64 * 1024;

function parse(body: unknown): LiveWebCallRequest | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = body as Record<string, unknown>;
  const text = (key: string, max = 2_048) => typeof value[key] === "string" && value[key].length <= max && value[key].trim() ? value[key].trim() : undefined;
  // An SDP must keep its trailing line break, so it is never trimmed.
  const sdp = typeof value.sdp === "string" && value.sdp.trim() && value.sdp.length <= MAX_SDP_BYTES ? value.sdp : undefined;
  const widgetId = text("widgetId", 128);
  if (!sdp || !widgetId || !(LIVE_WEB_CALL_WIDGET_IDS as readonly string[]).includes(widgetId)) return undefined;
  const agentId = text("agentId", 64);
  if (agentId && !isUuid(agentId)) return undefined;
  // Only the landing site's demo lets a visitor choose the language the agent speaks.
  const language = widgetId === "lobbystack-landing" ? (runtimeLocales as readonly string[]).find((locale) => locale === value.language) as RuntimeLocale | undefined : undefined;
  const optional = { language, businessSlug: text("businessSlug", 128), visitorId: text("visitorId", 128), pageUrl: text("pageUrl"), prospectDemoToken: text("prospectDemoToken", 512), agentId };
  return { sdp, widgetId, ...Object.fromEntries(Object.entries(optional).filter(([, entry]) => entry !== undefined)) };
}

/**
 * Times each stage of the call start for the Server-Timing header, so the
 * browser's network panel shows where the wait before the greeting goes.
 */
function createServerTiming() {
  const entries: string[] = [];
  let last = performance.now();
  return {
    mark(name: string) {
      const now = performance.now();
      entries.push(`${name};dur=${(now - last).toFixed(1)}`);
      last = now;
    },
    header: () => entries.join(", "),
  };
}

function denied(status: number, code: string, headers: Record<string, string>) {
  return NextResponse.json({ code, error: "The call couldn't start." }, { status, headers });
}

/**
 * Refuses a covered call from a country where numbers aren't sold, with the
 * same answer as any unavailable call. Only the log and the event say why.
 */
async function refusedForCountry(domain: ReturnType<typeof createWorkerDomainContext>, input: { businessId: string; call: NonNullable<ReturnType<typeof coveredBrowserCall>>; country: string | undefined }, headers: Record<string, string>) {
  console.info("[live] browser call refused for its country", { call: input.call, country: input.country });
  if (input.country) await recordBrowserCallRefused(domain, { businessId: input.businessId, call: input.call, countryCode: input.country });
  return denied(403, "voice_unavailable", headers);
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: publicCallCorsHeaders(request.headers.get("origin")) });
}

/**
 * Starts a browser call on GPT-Live: dashboard test calls, the website
 * widget, prospect demos and the landing site demo. The browser sends its
 * WebRTC offer; we check access, limits and minutes, record the call, create
 * the session with client delegation, hand it to the worker, and return
 * OpenAI's answer.
 */
export async function POST(request: Request) {
  const cors = publicCallCorsHeaders(request.headers.get("origin"));
  try {
    requireLivePrototype();
    const body = parse(await readJson(request));
    if (!body) return denied(400, "invalid_request", cors);
    const timing = createServerTiming();
    const access = await resolveLiveWebCallAccess(request, body);
    timing.mark("access");
    if (!("businessId" in access)) return denied(access.status, access.code, cors);

    const domain = createWorkerDomainContext();
    // A dashboard test call waits for the snapshot, which says whether the business has a number.
    const covered = coveredBrowserCall(access);
    if (covered && covered !== "dashboard_test_call") {
      const { allowed, country } = browserCallAllowedForRequest(request, covered);
      if (!allowed) return await refusedForCountry(domain, { businessId: access.businessId, call: covered, country }, cors);
    }
    const ipHash = requestIpHash(request);
    const maxDurationMs = Number(process.env.WEB_CALL_MAX_DURATION_MS) || undefined;
    const limit = await enforceWebVoiceRateLimits({
      businessId: access.businessId,
      origin: access.origin,
      ...(ipHash ? { ipHash } : {}),
      ...(access.visitorId ? { visitorId: access.visitorId } : {}),
      ...(access.prospectDemoId ? { prospectDemoId: access.prospectDemoId } : { dashboardTestCall: access.dashboardTestCall }),
    });
    if (!limit.allowed) return denied(limit.status, limit.code, cors);
    // The plan's calls at once limit customers' callers and the operator's
    // test calls, not the landing site's demo or calls that use no minutes.
    const limitCallsAtOnce = access.billable && !access.publicDemo;
    // The operator sees a refused test call's error, so only other callers post to the bell.
    const notifyCallsAtLimit = !access.dashboardTestCall;
    // The rate limit shields the database, so only allowed callers reach it.
    // The caller hears nothing until this request returns, so these
    // independent reads run together.
    const [billing, atLimit, loadedSnapshot] = await Promise.all([
      access.billable ? getWebVoiceBillingAllowance(domain, { businessId: access.businessId, ...(maxDurationMs ? { maxDurationMs } : {}) }) : undefined,
      // The plan's calls at once, checked before OpenAI bills a session.
      limitCallsAtOnce ? checkWebCallRoom(domain, { businessId: access.businessId, provider: "openai_live", notify: notifyCallsAtLimit }) : null,
      // A business that was never published has no snapshot until this builds one.
      getBusinessSnapshotForAgent(domain, { businessId: access.businessId, agentId: access.agentId }),
    ]);
    timing.mark("checks");
    if (billing && !billing.allowed) return denied(402, billing.errorCode ?? "voice_limit_reached", cors);
    if (atLimit) return denied(429, "concurrent_call_limit_reached", cors);
    if (!loadedSnapshot) return denied(409, "snapshot_missing", cors);
    const snapshot = withCallLanguage(loadedSnapshot, body.language);
    // The widget offers voice only to businesses with a phone number. That number can be another agent's.
    if (access.widgetId === "lobbystack-widget" && !businessHasPhoneNumber(snapshot)) return denied(403, "voice_unavailable", cors);
    if (covered === "dashboard_test_call") {
      const { allowed, country } = browserCallAllowedForRequest(request, covered, { businessHasPhoneNumber: businessHasPhoneNumber(snapshot) });
      if (!allowed) return await refusedForCountry(domain, { businessId: access.businessId, call: covered, country }, cors);
    }
    // Telemetry only; the call doesn't wait for it.
    void Promise.resolve(recordVoiceSnapshotLoaded(domain, { businessId: access.businessId, channel: "web_voice", provider: "openai_live" })).catch(() => undefined);

    const client = getLiveClient();
    const live = await client.live.create({ session: buildBrowserSessionConfig(snapshot), transport: { type: "webrtc", sdp: body.sdp } });
    timing.mark("openai");
    const sessionId = live.session.id;
    let callId: string | undefined;
    try {
      const call = await startLiveWebCall(domain, {
        businessId: access.businessId,
        sessionId,
        widgetId: access.widgetId,
        billable: access.billable,
        limitCallsAtOnce,
        notifyCallsAtLimit,
        ...(access.agentId ? { agentId: access.agentId } : {}),
        ...(maxDurationMs ? { maxDurationMs } : {}),
        ...(access.prospectDemoId ? { sessionPurpose: "prospect_demo", prospectDemoId: access.prospectDemoId } : {}),
        // Prospect demos keep no page URL.
        ...(body.pageUrl && !access.prospectDemoId ? { originUrl: body.pageUrl } : {}),
        ...(request.headers.get("user-agent") ? { userAgent: request.headers.get("user-agent")!.slice(0, 512) } : {}),
      });
      callId = call.callId;
      timing.mark("record");
      await Promise.all([
        access.prospectDemoId ? recordProspectDemoCallStarted(domain, { businessId: access.businessId, prospectDemoId: access.prospectDemoId, callId, channel: "web_voice", provider: "openai_live" }) : undefined,
        attachWorkerToLiveSession({
          sessionId,
          businessId: access.businessId,
          callId,
          ...(call.conversationId ? { conversationId: call.conversationId } : {}),
          channel: "web_voice",
          ...(call.agentId ? { agentId: call.agentId } : {}),
          ...(call.maxDurationMs ? { maxDurationMs: call.maxDurationMs } : {}),
          ...(access.prospectDemoId ? { intakeOnly: true } : {}),
          ...(body.language ? { language: body.language } : {}),
        }),
      ]);
      timing.mark("attach");
      return NextResponse.json({ sessionId, endToken: liveSessionEndToken(sessionId), sdp: live.transport.sdp, agentGreets: Boolean(snapshot.greeting?.trim()), ...(call.maxDurationMs ? { maxDurationMs: call.maxDurationMs } : {}) }, { status: 201, headers: { ...cors, "server-timing": timing.header() } });
    } catch (error) {
      // The session exists at OpenAI; end it so nothing talks or bills without us.
      // The worker may be the reason the start failed, so OpenAI's own hangup
      // is the fallback.
      await endLiveBrowserSession(sessionId)
        .catch(() => client.live.sessions.hangup(sessionId))
        .catch((endError: unknown) => console.error("[live] couldn't end a browser session after a failed start", endError instanceof Error ? endError.message : endError));
      // OpenAI bills 15 seconds for creating a WebRTC session, even one that never starts.
      if (callId) await finishLiveCall(domain, { businessId: access.businessId, callId, seconds: WEBRTC_CREATION_SECONDS, measuredSeconds: 0, end: "setup_failed", channel: "web_voice" }).catch(() => undefined);
      if (access.prospectDemoId) await recordProspectDemoCallError(domain, { businessId: access.businessId, prospectDemoId: access.prospectDemoId, ...(callId ? { callId } : {}), reason: "web_call_start_failed" }).catch(() => undefined);
      const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
      if (code === "voice_limit_reached") return denied(402, code, cors);
      // Another call took the last slot while this one opened its session.
      if (code === "concurrent_call_limit_reached") return denied(429, code, cors);
      throw error;
    }
  } catch (error) {
    const response = asApiResponse(error);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }
}
