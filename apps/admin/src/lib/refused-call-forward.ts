import { admitRefusedCallForward, resolveRefusedCallForward, type DomainContext } from "@lobbystack/domain";
import { appBaseUrl } from "@lobbystack/providers/telephony/config";
import { forwardTwiml, rejectTwiml } from "@lobbystack/providers/twilio/staffFirstTwiml";

/** The query parameter on the voice webhook that marks Twilio's report that a forward ended. Its value is the business. */
export const FORWARD_ENDED_PARAM = "forwardEnded";

/** Where Twilio reports a forward over. The voice webhook checks the signature, which covers the query. */
export function forwardEndedUrl(businessId: string): string {
  const url = new URL(`${appBaseUrl()}/api/webhooks/twilio/voice`);
  url.searchParams.set(FORWARD_ENDED_PARAM, businessId);
  return url.toString();
}

/**
 * The TwiML for a call on Twilio the agent won't take: a forward to where the
 * business's fallback points, or a busy signal when it has nowhere to send
 * the call. Forwards have a limit of their own, the plan's number of calls at
 * once, and each counts until Twilio reports it over, so past that limit the
 * caller gets a busy signal too.
 */
export async function refusedCallTwiml(context: DomainContext, input: { businessId: string; called: string; forwardedFrom?: string | undefined; callSid?: string | undefined }): Promise<string> {
  const to = await resolveRefusedCallForward(context, { businessId: input.businessId, e164: input.called, forwardedFrom: input.forwardedFrom, provider: "twilio" });
  // Twilio sends CallSid with every call; without it the forward couldn't be counted or freed.
  if (!to || !input.callSid) return rejectTwiml();
  if (await admitRefusedCallForward(context, { businessId: input.businessId, providerCallId: input.callSid })) return rejectTwiml();
  return forwardTwiml(to, forwardEndedUrl(input.businessId));
}
