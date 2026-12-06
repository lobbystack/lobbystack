import { assertCertificationOperationAllowed, assertCertificationRecipient } from "@lobbystack/shared";

import { alertSmsFrom, appBaseUrl } from "../telephony/config";
import { guardNumberMissing } from "../telephony/numberMissing";
import { CARRIERS_FORWARDING_REFUSED_CALLS, CarrierNumberMissingError, NumberOrderPendingError, type AlertSmsSender, type AvailablePhoneNumber, type CallCostLookup, type CarrierAdapters, type LineType, type LineTypeLookup, type NumberInventory, type NumberRouting, type OwnedNumberList, type PhoneVerifier, type SmsSender, type SmsStatusCallbackIds } from "../telephony/types";
import { telnyxConfigured, telnyxRegistration, telnyxRequirementGroupId } from "./registration";
import { TelnyxApiError, TelnyxClient, telnyxPathNumber } from "./telnyxClient";
import { createTelnyxRegistrar } from "./telnyxRegistrar";
import { permanentTelnyxSmsErrorCode, telnyxMessagePricing, type TelnyxMessage } from "./webhooks";

type Env = Record<string, string | undefined>;
type Data<T> = { data: T };

type TelnyxAvailableNumber = {
  phone_number: string;
  region_information?: Array<{ region_type?: string; region_name?: string }>;
  features?: Array<{ name?: string }>;
  cost_information?: { monthly_cost?: string; currency?: string };
};
type TelnyxPhoneNumber = { id: string; phone_number: string; customer_reference?: string | null; connection_id?: string | null };
type TelnyxNumberOrder = { id: string; status?: string; connection_id?: string | number | null; requirements_met?: boolean; phone_numbers?: Array<{ phone_number?: string; status?: string; requirements_met?: boolean }> };

/** A number order that ended without the number. `unavailable` when Telnyx couldn't sell the number, rather than missing paperwork. */
export class TelnyxNumberOrderError extends Error {
  readonly unavailable: boolean;
  constructor(message: string, unavailable: boolean) {
    super(message);
    this.name = "TelnyxNumberOrderError";
    this.unavailable = unavailable;
  }
}

export type TelnyxCarrierOptions = {
  client?: TelnyxClient;
  /** How long to wait between number order checks, and how many checks to make. An order still pending after them is checked again on the claim's next attempt. */
  orderPoll?: { intervalMs: number; attempts: number };
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Runs a call on one /phone_numbers resource. Telnyx answers 404 when the
 * account no longer has the number, which becomes CarrierNumberMissingError.
 * Wrap only calls on the number itself: a missing connection answers 404 too.
 */
async function onNumber<T>(providerPhoneId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof TelnyxApiError && error.status === 404) throw new CarrierNumberMissingError("telnyx", providerPhoneId, error);
    throw error;
  }
}

const digits = (phone: string) => phone.replace(/\D/g, "");
const E164 = /^\+[1-9]\d{7,14}$/;
/** Tags the SIP connections this adapter makes for one number each, so a release deletes only those. */
export const TELNYX_NUMBER_CONNECTION_TAG = "lobbystack-number";
const detailRecordPageSize = 50;
// 20 pages of 50 cover 1,000 calls on the account since the one being priced.
const maxDetailRecordPages = 20;
// Telnyx's largest page of numbers.
const ownedNumbersPageSize = 250;
const maxOwnedNumberPages = 400;
type TelnyxPageMeta = { total_pages?: number; total_results?: number; page_number?: number; page_size?: number };

/** Telnyx's Number Lookup carrier types, in the line types the onboarding phone step checks. */
export function telnyxLineType(type: string | null | undefined): LineType | null {
  switch (type?.trim().toLowerCase()) {
    case "mobile": return "mobile";
    case "fixed line": return "landline";
    // Telnyx doesn't tell fixed from non-fixed VoIP; the phone step refuses both.
    case "voip": return "nonFixedVoip";
    case "toll free": return "tollFree";
    case "premium rate": return "premium";
    case "shared cost": return "sharedCost";
    case "personal number": return "personal";
    case "pager": return "pager";
    case "uan": return "uan";
    case "voicemail": return "voicemail";
    // A line Telnyx can't place as fixed or mobile may take texts, so it isn't refused.
    case "fixed line or mobile":
    case "unknown": return "unknown";
    default: return null;
  }
}

function availableNumber(number: TelnyxAvailableNumber, countryCode: string): AvailablePhoneNumber {
  const region = (type: string) => number.region_information?.find((entry) => entry.region_type === type)?.region_name?.trim() || undefined;
  const locality = region("location") ?? region("rate_center");
  const state = region("state");
  const features = new Set((number.features ?? []).map((feature) => feature.name?.toLowerCase()));
  return { phoneE164: number.phone_number, ...(locality ? { locality } : {}), ...(state ? { region: state } : {}), countryCode: countryCode.toUpperCase(), capabilities: { sms: features.has("sms"), voice: features.has("voice") } };
}

function smsSender(client: TelnyxClient, env: Env): SmsSender {
  return {
    carrier: "telnyx",
    sendSms: async (input) => {
      assertCertificationRecipient("phone", input.to);
      const sent = await client.post<Data<TelnyxMessage>>("/messages", { from: input.from, to: input.to, text: input.body, ...(input.statusCallback ? { webhook_url: input.statusCallback } : {}) });
      if (!sent.data.id) throw new Error("Telnyx accepted the text without an id.");
      return { providerMessageId: sent.data.id };
    },
    // Telnyx doesn't sign the URL, so the ids only pick the row; the signature covers the status itself.
    statusCallbackUrl: (ids: SmsStatusCallbackIds) => {
      const url = new URL(`${appBaseUrl(env)}/api/webhooks/telnyx/status`);
      for (const [key, value] of Object.entries(ids)) if (value) url.searchParams.set(key, value);
      return url.toString();
    },
    // GET /messages answers 404 for a text Telnyx has delivered, so read its detail record, which has a flat cost.
    getMessagePricing: async ({ providerMessageId }) => {
      const record = ((await client.get<Data<Array<{ cost?: string; currency?: string; parts?: number; sent_at?: string; completed_at?: string }>>>("/detail_records", { "filter[record_type]": "messaging", "filter[date_range]": "last_2_days", "filter[id]": providerMessageId, "page[size]": 1 })).data ?? [])[0];
      if (!record) return {};
      return telnyxMessagePricing({ ...(record.cost !== undefined ? { cost: { amount: record.cost, ...(record.currency ? { currency: record.currency } : {}) } } : {}), ...(record.parts !== undefined ? { parts: record.parts } : {}), ...(record.sent_at ? { sent_at: record.sent_at } : {}), ...(record.completed_at ? { completed_at: record.completed_at } : {}) });
    },
    permanentErrorCode: permanentTelnyxSmsErrorCode,
  };
}

/**
 * The Telnyx account in TELNYX_API_KEY, behind the telephony interfaces.
 * Numbers answer through the FQDN connection to OpenAI in
 * a SIP connection of their own (see createNumberConnection), with
 * OPENAI_PROJECT_ID as each number's translated number, and go to the TeXML
 * application in
 * TELNYX_TEXML_APPLICATION_ID for the fallback. See docs/voice/runtime.md.
 * Undefined without an API key.
 */
export function createTelnyxCarrier(env: Env = process.env, options: TelnyxCarrierOptions = {}): CarrierAdapters | undefined {
  if (!options.client && !telnyxConfigured(env)) return undefined;
  const client = options.client ?? new TelnyxClient({ apiKey: env.TELNYX_API_KEY!.trim() });
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const orderPoll = options.orderPoll ?? { intervalMs: 3_000, attempts: 10 };
  const sipConnectionId = env.TELNYX_SIP_CONNECTION_ID?.trim();
  const openAiProjectId = env.OPENAI_PROJECT_ID?.trim();
  const outboundVoiceProfileId = env.TELNYX_OUTBOUND_VOICE_PROFILE_ID?.trim();
  const texmlApplicationId = env.TELNYX_TEXML_APPLICATION_ID?.trim();
  const messagingProfileId = env.TELNYX_MESSAGING_PROFILE_ID?.trim();
  const fallbackUrl = `${appBaseUrl(env)}/api/webhooks/telnyx/voice`;

  // Telnyx answers 404 for every number on another account's key, so a missing number counts only once a resource this deployment set up answers.
  const accountResource = [
    { variable: "TELNYX_TEXML_APPLICATION_ID", id: texmlApplicationId, path: "/texml_applications" },
    { variable: "TELNYX_OUTBOUND_VOICE_PROFILE_ID", id: outboundVoiceProfileId, path: "/outbound_voice_profiles" },
    { variable: "TELNYX_MESSAGING_PROFILE_ID", id: messagingProfileId, path: "/messaging_profiles" },
  ].find((resource) => resource.id);
  const account = {
    resource: accountResource ? `the resource in ${accountResource.variable}` : "the TeXML application, outbound voice profile or messaging profile",
    confirm: async () => {
      if (!accountResource) throw new Error("none of them is set");
      await client.get(`${accountResource.path}/${encodeURIComponent(accountResource.id!)}`);
    },
  };
  const confirmedNumberMissing = guardNumberMissing("telnyx", account);

  /**
   * A SIP connection to OpenAI for one number. The GPT-Live webhook finds a
   * number by To, and by this connection in X-Telnyx-Connection-id if To
   * doesn't have it. Settings follow Telnyx's GPT-Live guide.
   */
  const createNumberConnection = async (e164: string): Promise<string> => {
    const connection = (await client.post<Data<{ id: string | number }>>("/fqdn_connections", {
      connection_name: `LobbyStack ${e164}`,
      transport_protocol: "TLS",
      encrypted_media: "SRTP",
      inbound: { codecs: ["OPUS", "G711U", "G711A"], sip_compact_headers_enabled: false },
      tags: [TELNYX_NUMBER_CONNECTION_TAG],
    })).data;
    const id = String(connection.id);
    try {
      await client.post("/fqdns", { connection_id: id, fqdn: "sip.api.openai.com", port: 5061, dns_record_type: "a" });
      // Transfers dial out through this profile. Telnyx refuses it on a connection that still expects credentials.
      if (outboundVoiceProfileId) await client.patch(`/fqdn_connections/${encodeURIComponent(id)}`, { outbound: { fqdn_authentication_method: "ip-authentication", outbound_voice_profile_id: outboundVoiceProfileId } });
    } catch (error) {
      await deleteNumberConnection(id);
      throw error;
    }
    return id;
  };

  /** Deletes a connection this adapter made for one number, and nothing else. */
  const deleteNumberConnection = async (id: string): Promise<void> => {
    try {
      const connection = (await client.get<Data<{ tags?: string[] }>>(`/fqdn_connections/${encodeURIComponent(id)}`)).data;
      if (!connection.tags?.includes(TELNYX_NUMBER_CONNECTION_TAG)) return;
      await client.delete(`/fqdn_connections/${encodeURIComponent(id)}`);
    } catch (error) {
      if (!(error instanceof TelnyxApiError && error.status === 404)) throw error;
    }
  };

  const search = async (input: { countryCode: string; kind: string; areaCode?: string; city?: string; regionCode?: string; sms?: boolean; limit: number }) =>
    (await client.get<Data<TelnyxAvailableNumber[]>>("/available_phone_numbers", {
      "filter[country_code]": input.countryCode.toUpperCase(),
      "filter[phone_number_type]": input.kind,
      // Hosted businesses text from the shared sender, so a number only has to take calls.
      "filter[features][]": input.sms ? ["voice", "sms"] : ["voice"],
      ...(input.areaCode && /^\d+$/.test(input.areaCode) ? { "filter[national_destination_code]": input.areaCode } : {}),
      ...(input.city ? { "filter[locality]": input.city } : {}),
      ...(input.regionCode ? { "filter[administrative_area]": input.regionCode } : {}),
      "filter[limit]": Math.max(1, Math.min(20, Math.trunc(input.limit))),
    })).data ?? [];

  const findOwned = async (e164: string): Promise<TelnyxPhoneNumber | null> =>
    // The filter matches digits anywhere in the number, so compare the whole number here.
    ((await client.get<Data<TelnyxPhoneNumber[]>>("/phone_numbers", { "filter[phone_number]": digits(e164), "page[size]": 20 })).data ?? []).find((number) => number.phone_number === e164) ?? null;

  /**
   * Every number on the account. Each page must carry its own number and the
   * same totals as the first, every page before the last must be full, and
   * the numbers must add up to the reported total. Anything else throws.
   */
  const listOwned = async (): Promise<OwnedNumberList> => {
    const numbers = new Map<string, string>();
    let totals: { results: number; pages: number } | undefined;
    for (let page = 1; ; page += 1) {
      const answer = await client.get<{ data?: unknown; meta?: TelnyxPageMeta }>("/phone_numbers", { "page[number]": page, "page[size]": ownedNumbersPageSize });
      const meta = answer.meta;
      if (!Array.isArray(answer.data) || !meta || !Number.isInteger(meta.total_results) || !Number.isInteger(meta.total_pages) || meta.page_number !== page) throw new Error(`Telnyx answered page ${page} of the account's numbers without its data or paging.`);
      totals ??= { results: meta.total_results!, pages: meta.total_pages! };
      if (meta.total_results !== totals.results || meta.total_pages !== totals.pages) throw new Error(`The account's numbers changed while Telnyx listed them (page ${page}).`);
      const data = answer.data as Array<Partial<TelnyxPhoneNumber>>;
      if (page < totals.pages && data.length !== ownedNumbersPageSize) throw new Error(`Telnyx answered ${data.length} numbers on page ${page} of ${totals.pages}, short of ${ownedNumbersPageSize}.`);
      for (const number of data) {
        if (typeof number.id !== "string" || !number.id || typeof number.phone_number !== "string" || !number.phone_number) throw new Error(`Telnyx listed a number without its id or phone number on page ${page}.`);
        if (numbers.has(number.id)) throw new Error(`Telnyx listed number ${number.id} twice.`);
        numbers.set(number.id, number.phone_number);
      }
      if (page >= totals.pages) break;
      if (page >= maxOwnedNumberPages) throw new Error(`The account has more than ${maxOwnedNumberPages} pages of numbers.`);
    }
    if (numbers.size !== totals.results) throw new Error(`Telnyx listed ${numbers.size} numbers but reported ${totals.results}.`);
    return { numbers: [...numbers].map(([providerPhoneId, e164]) => ({ providerPhoneId, e164 })), reportedTotal: totals.results };
  };

  const inventory: NumberInventory = {
    carrier: "telnyx",
    listOwnedPhoneNumbers: listOwned,
    confirmAccount: account.confirm,
    // Telnyx has no postal code filter, so a postal code search searches the whole country.
    // An account Telnyx hasn't verified sees numbers with masked digits, such as +14353------, which can't be ordered.
    listAvailablePhoneNumbers: async (input) => (await search(input)).filter((number) => E164.test(number.phone_number)).map((number) => availableNumber(number, input.countryCode)).filter((number) => number.capabilities.voice && (!input.sms || number.capabilities.sms)),
    /** Telnyx prices each number it offers; the first one on offer stands in for the kind. */
    getPhoneNumberMonthlyPrice: async ({ countryCode, kind }) => {
      const cost = (await search({ countryCode, kind, limit: 1 }))[0]?.cost_information;
      const amount = cost?.monthly_cost === undefined ? NaN : Number(cost.monthly_cost);
      if (!Number.isFinite(amount) || amount < 0) throw new Error(`Telnyx has no monthly price for ${kind} numbers in ${countryCode.toUpperCase()}.`);
      if (cost?.currency?.toUpperCase() !== "USD") throw new Error(`Telnyx prices numbers in ${countryCode.toUpperCase()} in ${cost?.currency}, not US dollars.`);
      return { monthlyCents: Math.round(amount * 100) };
    },
    findOwnedPhoneNumber: async ({ e164 }) => {
      const number = await findOwned(e164);
      return number ? { providerPhoneId: number.id, e164: number.phone_number, ...(number.customer_reference ? { friendlyName: number.customer_reference } : {}) } : null;
    },
    /**
     * Orders the number onto a SIP connection of its own and the messaging profile, under
     * the country's requirement group, and waits for the order to finish.
     * Telnyx orders run in the background, and one under requirement review
     * can take days, so a pending order throws NumberOrderPendingError and
     * the next attempt passes its id back to check it again.
     */
    purchasePhoneNumber: async ({ e164, countryCode, label, pendingOrderId, registration }) => {
      assertCertificationOperationAllowed();
      const fetchOrder = async (id: string) => (await client.get<Data<TelnyxNumberOrder>>(`/number_orders/${encodeURIComponent(id)}`)).data;
      let order: TelnyxNumberOrder;
      if (pendingOrderId) order = await fetchOrder(pendingOrderId);
      else {
        // A business's own requirement group stands in for the deployment's.
        const missing = registration ? undefined : telnyxRegistration(countryCode, env)?.missing[0];
        if (missing) throw new Error(`${missing} is required to buy a number in ${countryCode.toUpperCase()}. See docs/voice/runtime.md.`);
        const setup = routing.missingSetup();
        if (setup) throw new Error(setup);
        const requirementGroupId = registration?.registrationId ?? telnyxRequirementGroupId(countryCode, env);
        const connectionId = await createNumberConnection(e164);
        try {
          order = (await client.post<Data<TelnyxNumberOrder>>("/number_orders", {
            phone_numbers: [{ phone_number: e164, ...(requirementGroupId ? { requirement_group_id: requirementGroupId } : {}) }],
            connection_id: connectionId,
            ...(messagingProfileId ? { messaging_profile_id: messagingProfileId } : {}),
            customer_reference: label,
          })).data;
        } catch (error) {
          await deleteNumberConnection(connectionId).catch(() => undefined);
          throw error;
        }
      }
      for (let attempt = 0; order.status === "pending" && attempt < orderPoll.attempts; attempt += 1) {
        await sleep(orderPoll.intervalMs);
        order = await fetchOrder(order.id);
      }
      if (order.status === "pending") throw new NumberOrderPendingError(`Telnyx number order ${order.id} for ${e164} is still pending.`, order.id);
      if (order.status !== "success") {
        if (order.connection_id) await deleteNumberConnection(String(order.connection_id)).catch(() => undefined);
        const line = order.phone_numbers?.find((entry) => entry.phone_number === e164);
        throw new TelnyxNumberOrderError(`Telnyx number order ${order.id} for ${e164} ended as ${order.status ?? "unknown"}.`, line?.requirements_met !== false && order.requirements_met !== false);
      }
      // The order lists order lines, not numbers, so look the number up.
      const owned = await findOwned(e164);
      if (!owned) throw new Error(`Telnyx completed order ${order.id}, but ${e164} isn't on the account yet.`);
      return { providerPhoneId: owned.id, e164: owned.phone_number, ...(owned.connection_id ? { carrierConnectionId: String(owned.connection_id) } : {}) };
    },
    /** Releases the number, then the SIP connection it had to itself. */
    releasePhoneNumber: ({ providerPhoneId }) => confirmedNumberMissing(async () => {
      assertCertificationOperationAllowed();
      const path = `/phone_numbers/${encodeURIComponent(providerPhoneId)}`;
      const connectionId = (await onNumber(providerPhoneId, () => client.get<Data<TelnyxPhoneNumber>>(path))).data.connection_id;
      await onNumber(providerPhoneId, () => client.delete(path));
      if (connectionId) await deleteNumberConnection(String(connectionId));
    }),
    isNumberUnavailableError: (error) => error instanceof TelnyxNumberOrderError && error.unavailable,
  };

  const routing: NumberRouting = {
    carrier: "telnyx",
    // A refused call is retried, then forwarded to the number stored on the Telnyx number.
    forwardsRefusedCalls: CARRIERS_FORWARDING_REFUSED_CALLS.includes("telnyx"),
    missingSetup: () => !openAiProjectId ? "OPENAI_PROJECT_ID is required to route Telnyx numbers to GPT-Live. See docs/voice/runtime.md." : undefined,
    routeNumber: ({ providerPhoneId, mode, refusedCallsForwardTo, carrierConnectionId }) => confirmedNumberMissing(async () => {
      assertCertificationOperationAllowed();
      if (mode === "staff_first") throw new Error("Telnyx numbers don't support staff answers first yet.");
      const path = `/phone_numbers/${encodeURIComponent(providerPhoneId)}`;
      if (mode === "receptionist") {
        const missing = routing.missingSetup();
        if (missing) throw new Error(missing);
        // A number without a connection of its own, such as one on the shared TELNYX_SIP_CONNECTION_ID, gets one.
        const number = (await onNumber(providerPhoneId, () => client.get<Data<TelnyxPhoneNumber>>(path))).data;
        const connectionId = carrierConnectionId ?? await createNumberConnection(number.phone_number);
        await onNumber(providerPhoneId, () => client.patch(path, { connection_id: connectionId }));
        // The translated number puts the OpenAI project in the Request-URI, which is how OpenAI finds the project. ignore_for_to_header keeps the dialled number in To.
        await onNumber(providerPhoneId, () => client.patch(`${path}/voice`, {
          translated_number: openAiProjectId,
          translated_number_config: "ignore_for_to_header",
          call_forwarding: refusedCallsForwardTo ? { call_forwarding_enabled: true, forwards_to: refusedCallsForwardTo, forwarding_type: "on-failure" } : { call_forwarding_enabled: false },
        }));
        return { target: `sip-connection:${connectionId}`, carrierConnectionId: connectionId };
      }
      if (!texmlApplicationId) throw new Error("TELNYX_TEXML_APPLICATION_ID is required to route a Telnyx number to the fallback. See docs/voice/runtime.md.");
      // Telnyx won't keep forwarding on a number assigned to an application, and TeXML must see the dialled number, not the project.
      await onNumber(providerPhoneId, () => client.patch(`${path}/voice`, { translated_number: "", call_forwarding: { call_forwarding_enabled: false } }));
      await onNumber(providerPhoneId, () => client.patch(path, { connection_id: texmlApplicationId }));
      // The number's own connection stays, for when it comes back to the agent.
      return { target: fallbackUrl, ...(carrierConnectionId ? { carrierConnectionId } : {}) };
    }),
  };

  const verifyProfileId = env.TELNYX_VERIFY_PROFILE_ID?.trim();
  // The SMS language comes from the profile, so a code goes out in the profile's language whatever the locale.
  const verifier: PhoneVerifier | undefined = verifyProfileId ? {
    carrier: "telnyx",
    sendCode: async ({ to }) => {
      assertCertificationRecipient("phone", to);
      return { sid: (await client.post<Data<{ id: string }>>("/verifications/sms", { phone_number: to, verify_profile_id: verifyProfileId })).data.id };
    },
    checkCode: async ({ to, code }) => {
      const result = (await client.post<Data<{ response_code?: string }>>(`/verifications/by_phone_number/${telnyxPathNumber(to)}/actions/verify`, { code, verify_profile_id: verifyProfileId })).data;
      return result.response_code === "accepted" ? "approved" : "pending";
    },
  } : undefined;

  const lineTypes: LineTypeLookup = {
    carrier: "telnyx",
    lookupLineType: async (phone) => telnyxLineType((await client.get<Data<{ carrier?: { type?: string | null } }>>(`/number_lookup/${telnyxPathNumber(phone)}`, { type: "carrier" })).data.carrier?.type),
  };

  const callCost: CallCostLookup = {
    carrier: "telnyx",
    // Telnyx's sip-trunking detail record fields aren't in its API spec; these follow its other call records. See docs/voice/runtime.md.
    ...({
      findLiveCallCost: async ({ from, near }: { from: string; near: Date }) => {
        const windowMs = 2 * 60_000;
        const oldest = near.getTime() - windowMs;
        type DetailRecord = { id?: string; started_at?: string; cost?: string | number; currency?: string; cli?: string; connection_id?: string | number; connection_name?: string };
        // Our calls arrive on a number's own connection, or the shared one numbers used before.
        const ours = (record: DetailRecord) => (sipConnectionId !== undefined && String(record.connection_id ?? "") === sipConnectionId) || Boolean(record.connection_name?.startsWith("LobbyStack +"));
        let best: { record: DetailRecord; distance: number } | undefined;
        // Records come newest first for the whole account, so page back until they start before the call's window.
        for (let page = 1; page <= maxDetailRecordPages; page += 1) {
          const records = (await client.get<Data<DetailRecord[]>>("/detail_records", { "filter[record_type]": "sip-trunking", "filter[date_range]": "last_2_days", sort: "-started_at", "page[size]": detailRecordPageSize, "page[number]": page })).data ?? [];
          for (const record of records) {
            if (!record.id || !record.started_at || !ours(record) || digits(record.cli ?? "") !== digits(from)) continue;
            const distance = Math.abs(new Date(record.started_at).getTime() - near.getTime());
            if (distance <= windowMs && (!best || distance < best.distance)) best = { record, distance };
          }
          const last = records.at(-1)?.started_at;
          if (records.length < detailRecordPageSize || (last && new Date(last).getTime() < oldest)) break;
        }
        if (!best?.record.id) return undefined;
        const price = Number(best.record.cost);
        const unit = best.record.currency?.toLowerCase();
        return { providerCallId: best.record.id, ...(Number.isFinite(price) ? { providerPrice: price } : {}), ...(unit ? { providerPriceUnit: unit } : {}), ...(Number.isFinite(price) && unit === "usd" ? { providerCostUsd: Math.abs(price) } : {}) };
      },
    }),
  };

  return { carrier: "telnyx", inventory, routing, sms: smsSender(client, env), ...(verifier ? { verifier } : {}), lineTypes, callCost, registrar: createTelnyxRegistrar(client) };
}

/** The shared sender on Telnyx, through the account's API key. It sends only from the shared sender. */
export function createTelnyxAlertSms(env: Env = process.env, client?: TelnyxClient): AlertSmsSender | undefined {
  const from = alertSmsFrom(env);
  if (!from || (!client && !telnyxConfigured(env))) return undefined;
  const sender = smsSender(client ?? new TelnyxClient({ apiKey: env.TELNYX_API_KEY!.trim() }), env);
  return {
    ...sender,
    from,
    sendSms: (input) => {
      if (input.from !== from) throw new Error("The alert sender cannot use another number.");
      return sender.sendSms(input);
    },
  };
}

export { TelnyxApiError };
