import { NextResponse } from "next/server";

import { enqueueNumberRegistrationSync } from "@lobbystack/domain";
import { appBaseUrl } from "@lobbystack/providers/telephony/config";
import { resolveTwilioWebhookUrl, validateTwilioSignature } from "@lobbystack/providers/twilio/webhookSecurity";
import { createWorkerDomainContext } from "@/lib/domain-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Twilio reports a change to a business's regulatory bundle here. The body
 * isn't trusted beyond its signature: the worker reads the bundle from
 * Twilio. A registration that isn't in review is acknowledged and ignored.
 */
export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const params = Object.fromEntries(new URLSearchParams(rawBody));
    const url = resolveTwilioWebhookUrl(request.url, `${appBaseUrl(process.env)}/api/webhooks/twilio/regulatory`);
    if (!validateTwilioSignature({ authToken: process.env.TWILIO_AUTH_TOKEN?.trim(), signatureHeader: request.headers.get("x-twilio-signature"), url, params })) return new NextResponse("Unauthorized", { status: 401 });
    const query = new URL(request.url).searchParams;
    const businessId = query.get("businessId") ?? "";
    const registrationId = query.get("registrationId") ?? "";
    if (!UUID.test(businessId) || !UUID.test(registrationId)) return NextResponse.json({ ok: true });
    await enqueueNumberRegistrationSync(createWorkerDomainContext(), { businessId, registrationId });
    return NextResponse.json({ ok: true });
  } catch {
    // Twilio retries; the worker's sync reads the bundle again within the half hour anyway.
    return NextResponse.json({ ok: false, error: "Temporary webhook failure." }, { status: 503, headers: { "Retry-After": "60" } });
  }
}
