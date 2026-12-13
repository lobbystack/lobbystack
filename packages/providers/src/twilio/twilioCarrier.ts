import { permanentSmsErrorCode } from "@lobbystack/shared";

import { alertSmsFrom, appBaseUrl, sipAddress } from "../telephony/config";
import { CarrierSettingMissingError, guardNumberMissing } from "../telephony/numberMissing";
import type { AlertSmsSender, CallCostLookup, CarrierAdapters, NumberInventory, NumberRouting, PhoneVerifier, LineTypeLookup, SmsSender, SmsStatusCallbackIds, TransferredCallLimiter } from "../telephony/types";
import { twilioConfigured, twilioRegistration, twilioRegulatoryDocuments } from "./registration";
import { getTwilioProviderErrorCode, TWILIO_ENDED_CALL_STATUSES, TwilioProvider, type TwilioCallLeg } from "./twilioProvider";
import { createTwilioRegistrar } from "./twilioRegistrar";

type Env = Record<string, string | undefined>;

/** TWILIO_STATUS_CALLBACK_URL with the row ids a status callback updates, or undefined when it isn't set. */
export function twilioStatusCallbackUrl(ids: SmsStatusCallbackIds, env: Env = process.env): string | undefined {
  const configured = env.TWILIO_STATUS_CALLBACK_URL;
  if (!configured) return undefined;
  try {
    const url = new URL(configured);
    for (const [key, value] of Object.entries(ids)) if (value) url.searchParams.set(key, value);
    return url.toString();
  } catch {
    return configured;
  }
}

function sipTrunkSid(env: Env, purpose: string): string {
  const trunkSid = env.TWILIO_SIP_TRUNK_SID?.trim();
  // A number off the trunk has nothing to answer it.
  if (!trunkSid) throw new Error(`TWILIO_SIP_TRUNK_SID is required to ${purpose}. See docs/voice/runtime.md.`);
  return trunkSid;
}

function smsSender(provider: TwilioProvider, env: Env): SmsSender {
  return {
    carrier: "twilio",
    sendSms: (input) => provider.sendSms(input),
    statusCallbackUrl: (ids) => twilioStatusCallbackUrl(ids, env),
    getMessagePricing: (input) => provider.getMessagePricing(input),
    permanentErrorCode: permanentSmsErrorCode,
  };
}

/**
 * The Twilio account in TWILIO_ACCOUNT_SID, behind the telephony interfaces.
 * Numbers join the Elastic SIP trunk in TWILIO_SIP_TRUNK_SID, and come off
 * it onto /api/webhooks/twilio/voice for the fallback or
 * /api/webhooks/twilio/staff-first/incoming when staff answer first.
 * Undefined without credentials.
 */
export function createTwilioCarrier(env: Env = process.env, provider?: TwilioProvider): CarrierAdapters | undefined {
  if (!provider && !twilioConfigured(env)) return undefined;
  const twilio = provider ?? new TwilioProvider({ accountSid: env.TWILIO_ACCOUNT_SID!.trim(), authToken: env.TWILIO_AUTH_TOKEN!.trim() });
  const webhook = (path: string) => `${appBaseUrl(env)}/api/webhooks/twilio/${path}`;
  // Twilio answers 404 for every number on another account's credentials, so a missing number counts only once the trunk answers.
  const account = {
    resource: "the SIP trunk in TWILIO_SIP_TRUNK_SID",
    confirm: async () => {
      const trunkSid = env.TWILIO_SIP_TRUNK_SID?.trim();
      if (!trunkSid) throw new CarrierSettingMissingError("TWILIO_SIP_TRUNK_SID");
      await twilio.fetchSipTrunk({ trunkSid });
    },
  };
  const confirmedNumberMissing = guardNumberMissing("twilio", account);
  const inventory: NumberInventory = {
    carrier: "twilio",
    listAvailablePhoneNumbers: (input) => twilio.listAvailablePhoneNumbers(input),
    getPhoneNumberMonthlyPrice: (input) => twilio.getPhoneNumberMonthlyPrice(input),
    findOwnedPhoneNumber: (input) => twilio.findOwnedPhoneNumber(input),
    listOwnedPhoneNumbers: () => twilio.listOwnedPhoneNumbers(),
    confirmAccount: account.confirm,
    purchasePhoneNumber: async (input) => {
      // A business's own bundle stands in for the deployment's.
      const documents = input.registration
        ? { bundleSid: input.registration.registrationId, ...(input.registration.addressId ? { addressSid: input.registration.addressId } : {}) }
        : twilioRegulatoryDocuments(input.countryCode, env);
      const missing = input.registration ? undefined : twilioRegistration(input.countryCode, env)?.missing[0];
      if (missing) throw new Error(`${missing} is required to buy a number in ${input.countryCode.toUpperCase()}. See docs/voice/runtime.md.`);
      return await twilio.purchasePhoneNumber({ e164: input.e164, friendlyName: input.label, smsUrl: webhook("sms"), statusCallbackUrl: webhook("status"), ...documents });
    },
    releasePhoneNumber: (input) => confirmedNumberMissing(() => twilio.releasePhoneNumber(input)),
    isNumberUnavailableError: (error) => getTwilioProviderErrorCode(error) === 21422,
  };
  const routing: NumberRouting = {
    carrier: "twilio",
    // A refused call fails over to the trunk's disaster recovery URL, /api/webhooks/twilio/voice.
    forwardsRefusedCalls: false,
    missingSetup: () => env.TWILIO_SIP_TRUNK_SID?.trim() ? undefined : "TWILIO_SIP_TRUNK_SID is required to provision a phone number. See docs/voice/runtime.md.",
    routeNumber: (input) => confirmedNumberMissing(async () => {
      const trunkSid = sipTrunkSid(env, input.mode === "receptionist" ? "route calls to the receptionist" : "route a phone number");
      if (input.mode === "receptionist") {
        await twilio.addNumberToSipTrunk({ trunkSid, providerPhoneId: input.providerPhoneId });
        return { target: `sip-trunk:${trunkSid}` };
      }
      if (input.mode === "staff_first") {
        // The admin app dials GPT-Live from the webhook. Without the project, a call would have nowhere to go.
        if (!sipAddress(env)) throw new Error("OPENAI_PROJECT_ID is required to ring staff first. See docs/voice/runtime.md.");
        const staffFirstUrl = webhook("staff-first/incoming");
        // If the webhook fails, the caller still reaches the agent.
        await twilio.routeNumber({ providerPhoneId: input.providerPhoneId, trunkSid, mode: "fallback", fallbackUrl: staffFirstUrl, errorUrl: webhook("staff-first/fallback") });
        return { target: staffFirstUrl };
      }
      const fallbackUrl = webhook("voice");
      await twilio.routeNumber({ providerPhoneId: input.providerPhoneId, trunkSid, mode: "fallback", fallbackUrl });
      return { target: fallbackUrl };
    }),
  };
  const verifyServiceSid = env.TWILIO_VERIFY_SERVICE_SID?.trim();
  const verifier: PhoneVerifier | undefined = verifyServiceSid ? {
    carrier: "twilio",
    sendCode: async ({ to, locale }) => ({ sid: (await twilio.verifyPhone({ to, serviceSid: verifyServiceSid, ...(locale ? { locale } : {}) })).verificationSid }),
    checkCode: ({ to, code }) => twilio.checkPhoneVerification({ to, code, serviceSid: verifyServiceSid }),
  } : undefined;
  const lineTypes: LineTypeLookup = { carrier: "twilio", lookupLineType: (phone) => twilio.lookupLineType(phone) };
  const trunkSid = env.TWILIO_SIP_TRUNK_SID?.trim();
  const callCost: CallCostLookup = {
    carrier: "twilio",
    // Without the trunk there's no telling which trunk call was ours, so GPT-Live calls go unpriced.
    ...(trunkSid ? {
      findLiveCallCost: async ({ from, dialled, near }: { from: string; dialled?: string[]; near: Date }) => {
        const providerCallId = await twilio.findTrunkCall({ trunkSid, from, near });
        if (providerCallId) return { providerCallId, ...await twilio.getCallPricing({ providerCallId }) };
        // A staff-first number's call reached GPT-Live from a voice webhook, off the trunk.
        const inbound = dialled?.length ? await twilio.findInboundCall({ from, dialled, near }) : undefined;
        return inbound ? { providerCallId: inbound, ...await twilio.getCallTreePricing({ providerCallId: inbound }) } : undefined;
      },
    } : {}),
    getCallPricing: (input) => twilio.getCallTreePricing(input),
  };
  // A SIP REFER on a trunk call makes Twilio dial a child leg on the same
  // trunk and number, and the trunk call ends. The child runs until a side
  // hangs up, so this ends it once it has run the cap. Without the trunk
  // there's no telling which calls are ours, so nothing is ended.
  const transferredCalls: TransferredCallLimiter | undefined = trunkSid ? {
    carrier: "twilio",
    endTransferredLegs: async ({ parentCallId, providerPhoneIds, maxMs, now = new Date() }) => {
      const ours = (leg: TwilioCallLeg) => leg.direction === "trunking-originating" && leg.trunkSid === trunkSid && leg.phoneNumberSid !== null && providerPhoneIds.includes(leg.phoneNumberSid);
      const parent = await twilio.getCallLeg({ providerCallId: parentCallId });
      if (!parent || !ours(parent)) return { status: "not_ours" };
      const ended: string[] = [];
      let waitUntil: Date | undefined;
      for (const leg of await twilio.listChildCalls({ parentCallId })) {
        if (leg.parentCallSid !== parentCallId || !ours(leg) || TWILIO_ENDED_CALL_STATUSES.has(leg.status)) continue;
        // A leg with no start time is still being queued: look again in a minute.
        const capAt = leg.startTime ? new Date(leg.startTime.getTime() + maxMs) : new Date(now.getTime() + 60_000);
        if (capAt > now) {
          if (!waitUntil || capAt < waitUntil) waitUntil = capAt;
          continue;
        }
        const status = leg.status === "in-progress" ? "completed" : "canceled";
        if (await twilio.endCall({ providerCallId: leg.sid, status })) ended.push(leg.sid);
      }
      return { status: "checked", ended, ...(waitUntil ? { waitUntil } : {}) };
    },
  } : undefined;
  // Bundles in a business's own name upload documents with the account's auth token.
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const registrar = accountSid && authToken ? createTwilioRegistrar({ accountSid, authToken, email: env.TWILIO_REGULATORY_EMAIL?.trim() || undefined }) : undefined;
  return { carrier: "twilio", inventory, routing, sms: smsSender(twilio, env), ...(verifier ? { verifier } : {}), lineTypes, callCost, ...(transferredCalls ? { transferredCalls } : {}), ...(registrar ? { registrar } : {}) };
}

/**
 * The account that owns the shared sender, through a REST key restricted to
 * sending texts. It sends only from the shared sender.
 */
export function createTwilioAlertSms(env: Env = process.env): AlertSmsSender | undefined {
  const accountSid = env.TWILIO_ALERT_ACCOUNT_SID;
  const apiKeySid = env.TWILIO_ALERT_API_KEY_SID;
  const apiKeySecret = env.TWILIO_ALERT_API_KEY_SECRET;
  const from = alertSmsFrom(env);
  if (!accountSid || !apiKeySid || !apiKeySecret || !from) return undefined;
  const provider = new TwilioProvider({ accountSid, apiKeySid, apiKeySecret });
  return {
    ...smsSender(provider, env),
    from,
    sendSms: (input) => {
      if (input.from !== from) throw new Error("Restricted alert provider cannot use another sender.");
      return provider.sendSms(input);
    },
  };
}
