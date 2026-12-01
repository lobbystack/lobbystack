import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { resolveRefusedCallForward } from "@lobbystack/domain";
import { forwardTwiml } from "@lobbystack/providers/twilio/staffFirstTwiml";
import { resolveTwilioWebhookUrl, validateTwilioSignature } from "@lobbystack/providers/twilio/webhookSecurity";
import { getAppDatabase } from "@/lib/api-helpers";
import { createWorkerDomainContext } from "@/lib/domain-context";
import { noteForwardedCall } from "@/lib/forwarded-calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

function twiml(verb: string): NextResponse {
  return new NextResponse(`<?xml version="1.0" encoding="UTF-8"?><Response>${verb}</Response>`, { status: 200, headers: { "content-type": "text/xml" } });
}

/**
 * Twilio asks here what to do with a call the agent won't answer: a
 * call to a number that's off the SIP trunk, or, as the trunk's disaster
 * recovery URL, a call GPT-Live refused because the plan is out of minutes
 * or on all the calls it takes at once.
 * resolveRefusedCallForward picks where to forward it, with the caller's own
 * caller ID, for at most FORWARDED_CALL_LIMIT_SECONDS; a call with nowhere to
 * go gets a busy signal.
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
    const to = await resolveRefusedCallForward(createWorkerDomainContext(), { businessId: routed.businessId, e164: routed.to, forwardedFrom: params.ForwardedFrom, provider: "twilio" });
    if (to) return new NextResponse(forwardTwiml(to), { status: 200, headers: { "content-type": "text/xml" } });
    return twiml('<Reject reason="busy"/>');
  } catch {
    return new NextResponse("Temporary webhook failure.", { status: 500 });
  }
}
