// Checks which carrier really sent a GPT-Live call, and only logs the answer.
// OpenAI passes the INVITE's SIP headers through as caller metadata, so the
// number that picked the business could be forged. On Twilio the call's
// X-Twilio-CallSid is looked up over REST, where Twilio says which account,
// trunk and number the call reached; on Telnyx the connection header is
// compared with the routed number's. Routing doesn't use any of it yet.
// See docs/voice/runtime.md.
import { and, eq } from "drizzle-orm";

import { phoneNumbers, withBusinessTransaction } from "@lobbystack/db";
import { TwilioProvider, type TwilioCallOrigin } from "@lobbystack/providers/twilio/twilioProvider";
import { getAppDatabase } from "@/lib/api-helpers";

type SipHeader = { name: string; value: string };

/** How long the Twilio lookup may take before it counts as a timeout. It never holds up the call. */
export const TWILIO_CALL_CHECK_TIMEOUT_MS = 2_000;

const TWILIO_CALL_SID = /^CA[0-9a-f]{32}$/;
// Twilio's own direction values. Anything else is logged as "other".
const TWILIO_DIRECTIONS = new Set(["inbound", "outbound-api", "outbound-dial", "trunking-originating", "trunking-terminating"]);

export type TwilioCallCheck =
  | { result: "fetched"; origin: TwilioCallOrigin; ageMs: number | null; verifyMs: number }
  | { result: "malformed" | "unconfigured" | "error" | "timeout"; verifyMs: number };

let provider: TwilioProvider | undefined;

function twilioProvider(): TwilioProvider | null {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!accountSid || !authToken) return null;
  provider ??= new TwilioProvider({ accountSid, authToken });
  return provider;
}

/**
 * The call's X-Twilio-CallSid, or undefined when it has none or the value
 * isn't shaped like a CallSid. The call record stores it so the worker can
 * end a transferred leg later.
 */
export function twilioCallSid(headers: readonly SipHeader[]): string | undefined {
  const value = headers.find((header) => header.name.toLowerCase() === "x-twilio-callsid")?.value.trim();
  return value && TWILIO_CALL_SID.test(value) ? value : undefined;
}

/**
 * Starts the Twilio lookup for a call that carries X-Twilio-CallSid, or returns
 * undefined without one. The promise never rejects and settles within the timeout.
 */
export function startTwilioCallCheck(headers: readonly SipHeader[]): Promise<TwilioCallCheck> | undefined {
  const callSid = headers.find((header) => header.name.toLowerCase() === "x-twilio-callsid")?.value.trim();
  if (callSid === undefined) return undefined;
  // The header is caller metadata too, so it only reaches Twilio's URL in the shape of a call SID.
  if (!TWILIO_CALL_SID.test(callSid)) return Promise.resolve({ result: "malformed", verifyMs: 0 });
  const twilio = twilioProvider();
  if (!twilio) return Promise.resolve({ result: "unconfigured", verifyMs: 0 });
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TwilioCallCheck>((resolve) => {
    timer = setTimeout(() => resolve({ result: "timeout", verifyMs: elapsed() }), TWILIO_CALL_CHECK_TIMEOUT_MS);
  });
  const fetched = twilio.getCallOrigin({ providerCallId: callSid }).then(
    (origin): TwilioCallCheck => ({ result: "fetched", origin, ageMs: origin.startedAt ? Math.max(0, Date.now() - origin.startedAt.getTime()) : null, verifyMs: elapsed() }),
    (): TwilioCallCheck => ({ result: "error", verifyMs: elapsed() }),
  );
  return Promise.race([fetched, timeout]).finally(() => clearTimeout(timer));
}

async function routedProviderPhoneId(businessId: string, e164: string): Promise<string | null> {
  return withBusinessTransaction(getAppDatabase().db, { businessId, actorType: "worker" }, async (tx) =>
    (await tx.select({ providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.e164, e164), eq(phoneNumbers.status, "active"))).limit(1))[0]?.providerPhoneId ?? null);
}

async function describeTwilio(check: Promise<TwilioCallCheck> | undefined, routed: { businessId: string; phone: string }) {
  if (!check) return { callSid: false };
  const settled = await check;
  if (settled.result !== "fetched") return { callSid: true, result: settled.result, verifyMs: settled.verifyMs };
  const { origin } = settled;
  // Null when the number's row couldn't be read, so a failed read never looks like a mismatch.
  const providerPhoneId = await routedProviderPhoneId(routed.businessId, routed.phone).catch(() => undefined);
  const trunkSid = process.env.TWILIO_SIP_TRUNK_SID?.trim();
  return {
    callSid: true,
    result: settled.result,
    direction: TWILIO_DIRECTIONS.has(origin.direction) ? origin.direction : "other",
    accountMatches: origin.accountSid === process.env.TWILIO_ACCOUNT_SID?.trim(),
    trunkMatches: trunkSid ? origin.trunkSid === trunkSid : null,
    numberMatches: providerPhoneId === undefined ? null : providerPhoneId !== null && origin.phoneNumberSid === providerPhoneId,
    ageMs: settled.ageMs,
    verifyMs: settled.verifyMs,
  };
}

/**
 * Logs `live.sip_auth` for a routed call: booleans, timings and Twilio's
 * direction only, never a header's value or the caller's number. Never throws.
 */
export async function logSipAuth(input: { sessionId: string; businessId: string; routedPhone: string; twilio: Promise<TwilioCallCheck> | undefined; telnyx: { connection: boolean; matches: boolean | null } }): Promise<void> {
  try {
    const twilio = await describeTwilio(input.twilio, { businessId: input.businessId, phone: input.routedPhone });
    console.info(JSON.stringify({ event: "live.sip_auth", sessionId: input.sessionId, twilio, telnyx: input.telnyx }));
  } catch (error) {
    console.warn("[live] couldn't check the call's carrier", error instanceof Error ? error.message : error);
  }
}
