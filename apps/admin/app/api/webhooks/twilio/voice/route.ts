import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { endRefusedCallForward } from "@lobbystack/domain";
import { resolveTwilioWebhookUrl, validateTwilioSignature } from "@lobbystack/providers/twilio/webhookSecurity";
import { getAppDatabase } from "@/lib/api-helpers";
import { createWorkerDomainContext } from "@/lib/domain-context";
import { noteForwardedCall } from "@/lib/forwarded-calls";
import { FORWARD_ENDED_PARAM, refusedCallTwiml } from "@/lib/refused-call-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const E164_PATTERN = /^\+[1-9]\d{7,14}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function twiml(verb: string): NextResponse {
  return new NextResponse(`<?xml version="1.0" encoding="UTF-8"?><Response>${verb}</Response>`, { status: 200, headers: { "content-type": "text/xml" } });
}

function xml(body: string): NextResponse {
  return new NextResponse(body, { status: 200, headers: { "content-type": "text/xml" } });
}

/**
 * Twilio asks here what to do with a call the agent won't answer: a
 * call to a number that's off the SIP trunk, or, as the trunk's disaster
 * recovery URL, a call GPT-Live refused because the plan is out of minutes
 * or on all the calls it takes at once.
 * refusedCallTwiml picks where to forward it, with the caller's own
 * caller ID, for at most FORWARDED_CALL_LIMIT_SECONDS; a call with nowhere to
 * go, or a business already on all its forwards at once, gets a busy signal.
 * With FORWARD_ENDED_PARAM in the query, Twilio is reporting that a forward
 * ended, which frees its slot.
 */
export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const params = Object.fromEntries(new URLSearchParams(rawBody));
    // Trial numbers belong to the main account, which signs with its auth token.
    const authToken = request.headers.get("x-twilio-signature-key-sid") ? undefined : process.env.TWILIO_AUTH_TOKEN;
    const publicUrl = process.env.APP_BASE_URL ? `${process.env.APP_BASE_URL.replace(/\/$/, "")}/api/webhooks/twilio/voice` : undefined;
    if (!validateTwilioSignature({ authToken, signatureHeader: request.headers.get("x-twilio-signature"), url: resolveTwilioWebhookUrl(request.url, publicUrl), params })) {
      return new NextResponse("Unauthorized", { status: 401 });
    }
    const forwardEnded = new URL(request.url).searchParams.get(FORWARD_ENDED_PARAM);
    if (forwardEnded !== null) {
      // The forward is over, so there's nothing left to do with the call. A
      // failed write leaves the slot taken only until the forward goes stale.
      if (UUID_PATTERN.test(forwardEnded) && params.CallSid) {
        await endRefusedCallForward(createWorkerDomainContext(), { businessId: forwardEnded, providerCallId: params.CallSid }).catch((error: unknown) => console.error("[voice] couldn't end a forward", error instanceof Error ? error.message : error));
      }
      return twiml("<Hangup/>");
    }
    // A trunk failover may address the call to the trunk's SIP URI rather than
    // the dialled number, so try each number Twilio sends, in this order.
    const dialled = [...new Set([params.To, params.Called].filter((phone): phone is string => Boolean(phone && E164_PATTERN.test(phone))))];
    let routed: { businessId: string; to: string } | undefined;
    for (const to of dialled) {
      const businessId = (await getAppDatabase().db.execute<{ business_id: string | null }>(sql`select app.resolve_business_by_phone(${to}) as business_id`)).rows[0]?.business_id;
      if (businessId) { routed = { businessId, to }; break; }
    }
    if (!routed) return twiml('<Reject reason="busy"/>');
    // Twilio names the line a forwarded call came through. The caller doesn't wait on it.
    if (params.ForwardedFrom) void noteForwardedCall({ businessId: routed.businessId, dialled: routed.to, from: params.From, candidates: [params.ForwardedFrom], source: "twilio" });
    // A line that forwards its missed calls here would send this call straight back, so that gets a busy signal too.
    return xml(await refusedCallTwiml(createWorkerDomainContext(), { businessId: routed.businessId, called: routed.to, forwardedFrom: params.ForwardedFrom, callSid: params.CallSid }));
  } catch {
    return new NextResponse("Temporary webhook failure.", { status: 500 });
  }
}
