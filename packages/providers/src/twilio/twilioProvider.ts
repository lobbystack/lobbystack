import { assertCertificationRecipient, assertCertificationOperationAllowed } from "@lobbystack/shared";

import { CarrierNumberMissingError, type AvailablePhoneNumber, type CallPricing, type LineType, type MessagePricing, type OwnedNumberList } from "../telephony/types";

// Twilio's largest page.
const OWNED_NUMBERS_PAGE_SIZE = 1000;
const OWNED_NUMBERS_MAX_PAGES = 100;

const API_BASE = "https://api.twilio.com";
const VERIFY_BASE = "https://verify.twilio.com/v2";
const LOOKUPS_BASE = "https://lookups.twilio.com/v2";
const PRICING_BASE = "https://pricing.twilio.com/v1";
const TRUNKING_BASE = "https://trunking.twilio.com/v1";

export type TwilioProviderConfig = {
  accountSid: string;
  fetch?: typeof fetch;
} & ({ authToken: string; apiKeySid?: never; apiKeySecret?: never } | { authToken?: never; apiKeySid: string; apiKeySecret: string });

export type TwilioMessagePricing = MessagePricing;
export type TwilioCallPricing = CallPricing;

export type TwilioCallOrigin = {
  accountSid: string;
  direction: string;
  trunkSid: string | null;
  phoneNumberSid: string | null;
  startedAt: Date | null;
};

export type TwilioProviderErrorCode = 21404 | 21422;

export class TwilioApiError extends Error {
  readonly status: number;
  readonly code: number | undefined;

  constructor(status: number, body: { code?: unknown; message?: unknown } | null, fallbackMessage: string) {
    const message = typeof body?.message === "string" && body.message ? body.message : fallbackMessage;
    super(message);
    this.name = "TwilioApiError";
    this.status = status;
    this.code = typeof body?.code === "number" ? body.code : undefined;
  }
}

export function getTwilioProviderErrorCode(error: unknown): TwilioProviderErrorCode | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = Number((error as { code?: unknown }).code);
  return code === 21404 || code === 21422 ? code : undefined;
}

/**
 * Runs a call on one IncomingPhoneNumbers resource. Twilio answers 404 (error
 * 20404) when the account no longer has the number, which becomes
 * CarrierNumberMissingError. Wrap only calls on the number itself: a missing
 * trunk answers 404 too.
 */
async function onNumber<T>(providerPhoneId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) throw new CarrierNumberMissingError("twilio", providerPhoneId, error);
    throw error;
  }
}

function isEmergencyAddressReleaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("emergency address") && (message.includes("remove") || message.includes("delete") || message.includes("release"));
}

function finiteNumber(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizedUnit(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : undefined;
}

function parseTwilioDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatIsoDateTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formBody(values: Record<string, string | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, value);
  }
  return params;
}

export type TwilioCallLeg = { sid: string; status: string; direction: string; trunkSid: string | null; phoneNumberSid: string | null; parentCallSid: string | null; startTime: Date | null };

export const TWILIO_ENDED_CALL_STATUSES: ReadonlySet<string> = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

type TwilioCallPayload = {
  sid: string;
  account_sid?: string;
  status: string;
  direction: string;
  to?: string;
  trunk_sid?: string | null;
  phone_number_sid?: string | null;
  parent_call_sid?: string | null;
  start_time?: string | null;
  date_created?: string | null;
  date_updated?: string | null;
  price?: string | null;
  price_unit?: string | null;
};

type TwilioMessagePayload = {
  sid: string;
  date_updated?: string | null;
  price?: string | null;
  price_unit?: string | null;
  num_segments?: string | null;
};

type TwilioIncomingPhoneNumberPayload = {
  sid: string;
  phone_number: string;
  friendly_name?: string | null;
  sms_url?: string | null;
  trunk_sid?: string | null;
  emergency_status?: string | null;
  emergency_address_sid?: string | null;
  emergency_address_status?: string | null;
};

type TwilioAvailablePhoneNumberPayload = {
  phone_number: string;
  locality?: string | null;
  region?: string | null;
  capabilities?: Record<string, boolean | undefined> | null;
};

type TwilioOwnedNumbersPagePayload = {
  page?: unknown;
  incoming_phone_numbers?: Array<{ sid?: unknown; phone_number?: unknown }>;
  next_page_uri?: string | null;
};

type TwilioCountryPricingPayload = {
  price_unit?: string | null;
  phone_number_prices?: Array<{
    number_type?: string | null;
    base_price?: string | number | null;
    current_price?: string | number | null;
  }> | null;
};

function callLeg(call: TwilioCallPayload): TwilioCallLeg {
  return {
    sid: call.sid,
    status: call.status,
    direction: call.direction,
    trunkSid: call.trunk_sid ?? null,
    phoneNumberSid: call.phone_number_sid ?? null,
    parentCallSid: call.parent_call_sid ?? null,
    startTime: parseTwilioDate(call.start_time),
  };
}

function twilioHttpStatus(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
}

export class TwilioProvider {
  private readonly accountBase: string;
  private readonly authorization: string;
  private readonly callFetch: typeof fetch | undefined;

  constructor(config: TwilioProviderConfig) {
    this.accountBase = `${API_BASE}/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}`;
    const credentials = config.apiKeySid
      ? `${config.apiKeySid}:${config.apiKeySecret}`
      : `${config.accountSid}:${config.authToken}`;
    this.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
    this.callFetch = config.fetch;
  }

  private async request<T>(method: "GET" | "POST" | "DELETE", url: string, body?: URLSearchParams): Promise<T> {
    const fetchImpl = this.callFetch ?? fetch;
    const response = await fetchImpl(url, {
      method,
      headers: {
        authorization: this.authorization,
        accept: "application/json",
        ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body } : {}),
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const errorBody = parsed && typeof parsed === "object" ? parsed as { code?: unknown; message?: unknown } : null;
      throw new TwilioApiError(response.status, errorBody, `Twilio ${method} ${new URL(url).pathname} failed with HTTP ${response.status}`);
    }
    return parsed as T;
  }

  private incomingPhoneNumberUrl(providerPhoneId: string): string {
    return `${this.accountBase}/IncomingPhoneNumbers/${encodeURIComponent(providerPhoneId)}.json`;
  }

  private callUrl(providerCallId: string): string {
    return `${this.accountBase}/Calls/${encodeURIComponent(providerCallId)}.json`;
  }

  async sendSms(input: { to: string; from: string; body: string; statusCallback?: string }): Promise<{ providerMessageId: string }> {
    assertCertificationRecipient("phone", input.to);
    const message = await this.request<TwilioMessagePayload>(
      "POST",
      `${this.accountBase}/Messages.json`,
      formBody({ To: input.to, From: input.from, Body: input.body, StatusCallback: input.statusCallback }),
    );
    return { providerMessageId: message.sid };
  }

  async getMessagePricing(input: { providerMessageId: string }): Promise<TwilioMessagePricing> {
    const message = await this.request<TwilioMessagePayload>(
      "GET",
      `${this.accountBase}/Messages/${encodeURIComponent(input.providerMessageId)}.json`,
    );
    const dateUpdated = parseTwilioDate(message.date_updated);
    const providerPrice = finiteNumber(message.price);
    const providerPriceUnit = normalizedUnit(message.price_unit);
    const providerNumSegments = finiteNumber(message.num_segments);
    return {
      ...(dateUpdated ? { providerUpdatedAt: dateUpdated.toISOString() } : {}),
      ...(providerPrice !== undefined ? { providerPrice } : {}),
      ...(providerPriceUnit !== undefined ? { providerPriceUnit } : {}),
      ...(providerPrice !== undefined && providerPriceUnit === "usd" ? { providerCostUsd: Math.abs(providerPrice) } : {}),
      ...(providerNumSegments !== undefined ? { providerNumSegments: Math.max(0, Math.trunc(providerNumSegments)) } : {}),
    };
  }

  /**
   * Finds the Twilio call behind a call that reached GPT-Live over the SIP
   * trunk. Twilio records that leg as `trunking-originating`, addressed to the
   * OpenAI SIP URI rather than the dialled number, so match the caller, the
   * trunk, and the start time closest to `near`.
   */
  async findTrunkCall(input: { trunkSid: string; from?: string; near: Date; windowMs?: number }): Promise<string | undefined> {
    const windowMs = input.windowMs ?? 2 * 60_000;
    const after = new Date(input.near.getTime() - windowMs);
    const before = new Date(input.near.getTime() + windowMs);
    const query = formBody({
      From: input.from,
      "StartTime>": formatIsoDateTime(after),
      "StartTime<": formatIsoDateTime(before),
      PageSize: "50",
    });
    const { calls = [] } = await this.request<{ calls?: TwilioCallPayload[] }>("GET", `${this.accountBase}/Calls.json?${query}`);
    let best: { sid: string; distance: number } | undefined;
    for (const call of calls) {
      const startTime = parseTwilioDate(call.start_time);
      if (!startTime || call.direction !== "trunking-originating" || call.trunk_sid !== input.trunkSid) continue;
      const distance = Math.abs(startTime.getTime() - input.near.getTime());
      if (distance > windowMs) continue;
      if (!best || distance < best.distance) best = { sid: call.sid, distance };
    }
    return best?.sid;
  }

  /** A call's fields that say where it came from and whether it's still going. Undefined when the account has no such call. */
  async getCallLeg(input: { providerCallId: string }): Promise<TwilioCallLeg | undefined> {
    try {
      return callLeg(await this.request<TwilioCallPayload>("GET", this.callUrl(input.providerCallId)));
    } catch (error) {
      if (twilioHttpStatus(error) === 404) return undefined;
      throw error;
    }
  }

  /** The calls Twilio started from `parentCallId`, such as the leg a SIP REFER dials. */
  async listChildCalls(input: { parentCallId: string }): Promise<TwilioCallLeg[]> {
    const query = formBody({ ParentCallSid: input.parentCallId, PageSize: "20" });
    const { calls = [] } = await this.request<{ calls?: TwilioCallPayload[] }>("GET", `${this.accountBase}/Calls.json?${query}`);
    return calls.map(callLeg);
  }

  /**
   * Ends a call: `completed` hangs up one in progress, `canceled` stops one
   * still queued or ringing. Returns false when the call had already ended.
   */
  async endCall(input: { providerCallId: string; status: "completed" | "canceled" }): Promise<boolean> {
    try {
      await this.request<unknown>("POST", this.callUrl(input.providerCallId), formBody({ Status: input.status }));
      return true;
    } catch (error) {
      // Twilio refuses to update a call that has ended; check before retrying.
      const leg = await this.getCallLeg(input);
      if (!leg || TWILIO_ENDED_CALL_STATUSES.has(leg.status)) return false;
      throw error;
    }
  }

  /** The inbound call behind a GPT-Live call a voice webhook dialled, nearest to `near`. Trunk calls never match, since they aren't `inbound`. */
  async findInboundCall(input: { from: string; dialled: string[]; near: Date; windowMs?: number }): Promise<string | undefined> {
    const windowMs = input.windowMs ?? 2 * 60_000;
    const query = formBody({
      From: input.from,
      "StartTime>": formatIsoDateTime(new Date(input.near.getTime() - windowMs)),
      "StartTime<": formatIsoDateTime(new Date(input.near.getTime() + windowMs)),
      PageSize: "50",
    });
    const { calls = [] } = await this.request<{ calls?: TwilioCallPayload[] }>("GET", `${this.accountBase}/Calls.json?${query}`);
    return calls
      .map((call) => ({ call, startTime: parseTwilioDate(call.start_time) }))
      .filter((entry): entry is { call: TwilioCallPayload; startTime: Date } =>
        Boolean(entry.startTime && entry.call.direction === "inbound" && entry.call.to && input.dialled.includes(entry.call.to)),
      )
      .sort((a, b) => Math.abs(a.startTime.getTime() - input.near.getTime()) - Math.abs(b.startTime.getTime() - input.near.getTime()))[0]?.call.sid;
  }

  /**
   * A call's price with every leg it dialled, which Twilio prices apart. Legs
   * that never connected have no price. Without the full total this returns no
   * cost, so the job tries again once Twilio has priced each leg.
   */
  async getCallTreePricing(input: { providerCallId: string }): Promise<TwilioCallPricing> {
    const childQuery = formBody({ ParentCallSid: input.providerCallId, PageSize: "20" });
    const [call, childPage] = await Promise.all([
      this.request<TwilioCallPayload>("GET", this.callUrl(input.providerCallId)),
      this.request<{ calls?: TwilioCallPayload[] }>("GET", `${this.accountBase}/Calls.json?${childQuery}`),
    ]);
    const children = childPage.calls ?? [];
    const prices = [call, ...children.filter((child) => child.status === "completed")].map((leg) => finiteNumber(leg.price));
    const providerPriceUnit = normalizedUnit(call.price_unit);
    const providerPrice = prices.every((price) => price !== undefined) ? prices.reduce<number>((total, price) => total + (price ?? 0), 0) : undefined;
    const dateUpdated = parseTwilioDate(call.date_updated);
    return {
      ...(dateUpdated ? { providerUpdatedAt: dateUpdated.toISOString() } : {}),
      ...(providerPrice !== undefined ? { providerPrice } : {}),
      ...(providerPriceUnit !== undefined ? { providerPriceUnit } : {}),
      ...(providerPrice !== undefined && providerPriceUnit === "usd" ? { providerCostUsd: Math.abs(providerPrice) } : {}),
    };
  }

  async getCallPricing(input: { providerCallId: string }): Promise<TwilioCallPricing> {
    const call = await this.request<TwilioCallPayload>("GET", this.callUrl(input.providerCallId));
    const dateUpdated = parseTwilioDate(call.date_updated);
    const providerPrice = finiteNumber(call.price);
    const providerPriceUnit = normalizedUnit(call.price_unit);
    return {
      ...(dateUpdated ? { providerUpdatedAt: dateUpdated.toISOString() } : {}),
      ...(providerPrice !== undefined ? { providerPrice } : {}),
      ...(providerPriceUnit !== undefined ? { providerPriceUnit } : {}),
      ...(providerPrice !== undefined && providerPriceUnit === "usd" ? { providerCostUsd: Math.abs(providerPrice) } : {}),
    };
  }

  /** Where a call came from, as Twilio recorded it: the account, direction, trunk and number it reached. */
  async getCallOrigin(input: { providerCallId: string }): Promise<TwilioCallOrigin> {
    const call = await this.request<TwilioCallPayload>("GET", this.callUrl(input.providerCallId));
    return {
      accountSid: call.account_sid ?? "",
      direction: call.direction,
      trunkSid: call.trunk_sid || null,
      phoneNumberSid: call.phone_number_sid || null,
      startedAt: parseTwilioDate(call.start_time) ?? parseTwilioDate(call.date_created),
    };
  }

  async releasePhoneNumber(input: { providerPhoneId: string }): Promise<void> {
    assertCertificationOperationAllowed();
    // Every call here is on the number itself.
    await onNumber(input.providerPhoneId, async () => {
      const url = this.incomingPhoneNumberUrl(input.providerPhoneId);
      try {
        await this.request<unknown>("DELETE", url);
        return;
      } catch (error) {
        if (!isEmergencyAddressReleaseError(error)) throw error;
      }
      await this.request<unknown>("POST", url, formBody({ EmergencyStatus: "Inactive" }));
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await this.request<TwilioIncomingPhoneNumberPayload>("GET", url);
        if (current.emergency_status !== "Active" && current.emergency_address_status !== "pending-unregistration") break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await this.request<unknown>("POST", url, formBody({ EmergencyAddressSid: "" }));
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await this.request<TwilioIncomingPhoneNumberPayload>("GET", url);
        if (!current.emergency_address_sid || current.emergency_address_status === "unregistered") break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await this.request<unknown>("DELETE", url);
    });
  }

  async verifyPhone(input: { to: string; serviceSid: string; locale?: string }): Promise<{ verificationSid: string; status: string }> {
    assertCertificationRecipient("phone", input.to);
    const verification = await this.request<{ sid: string; status: string }>(
      "POST",
      `${VERIFY_BASE}/Services/${encodeURIComponent(input.serviceSid)}/Verifications`,
      formBody({ To: input.to, Channel: "sms", Locale: input.locale }),
    );
    return { verificationSid: verification.sid, status: verification.status };
  }

  /** Twilio Verify's answer to a code: "approved" when it matches, "pending" when it doesn't. */
  async checkPhoneVerification(input: { to: string; code: string; serviceSid: string }): Promise<string> {
    const check = await this.request<{ status: string }>(
      "POST",
      `${VERIFY_BASE}/Services/${encodeURIComponent(input.serviceSid)}/VerificationCheck`,
      formBody({ To: input.to, Code: input.code }),
    );
    return check.status;
  }

  /** The line type from Twilio Lookup (mobile, landline, fixedVoip, nonFixedVoip, …), or null when Lookup doesn't know. */
  async lookupLineType(phoneE164: string): Promise<LineType | string | null> {
    const query = formBody({ Fields: "line_type_intelligence" });
    const result = await this.request<{ line_type_intelligence?: { type?: unknown } | null }>(
      "GET",
      `${LOOKUPS_BASE}/PhoneNumbers/${encodeURIComponent(phoneE164)}?${query}`,
    );
    const type = result.line_type_intelligence?.type;
    return typeof type === "string" && type ? type : null;
  }

  /**
   * Puts a number on the SIP trunk, where the agent answers, or takes
   * it off so Twilio asks `fallbackUrl` what to do with each call. Twilio asks
   * `errorUrl` when that webhook fails; without one, it reads out an error.
   */
  async routeNumber(input: { providerPhoneId: string; trunkSid: string; mode: "receptionist" | "fallback"; fallbackUrl: string; errorUrl?: string }): Promise<void> {
    assertCertificationOperationAllowed();
    if (input.mode === "receptionist") {
      await this.addNumberToSipTrunk(input);
      return;
    }
    const url = this.incomingPhoneNumberUrl(input.providerPhoneId);
    const number = await onNumber(input.providerPhoneId, () => this.request<TwilioIncomingPhoneNumberPayload>("GET", url));
    if (number.trunk_sid) {
      await this.request<unknown>(
        "DELETE",
        `${TRUNKING_BASE}/Trunks/${encodeURIComponent(number.trunk_sid)}/PhoneNumbers/${encodeURIComponent(input.providerPhoneId)}`,
      );
    }
    await onNumber(input.providerPhoneId, () =>
      this.request<unknown>(
        "POST",
        url,
        formBody({
          VoiceUrl: input.fallbackUrl,
          VoiceMethod: "POST",
          VoiceFallbackUrl: input.errorUrl ?? "",
          VoiceFallbackMethod: "POST",
        }),
      ),
    );
  }

  async listAvailablePhoneNumbers(input: { countryCode: string; kind: "local" | "mobile" | "toll_free"; areaCode?: string; city?: string; regionCode?: string; postalCode?: string; sms?: boolean; limit: number }): Promise<AvailablePhoneNumber[]> {
    const kindSegment = input.kind === "toll_free" ? "TollFree" : input.kind === "mobile" ? "Mobile" : "Local";
    const limit = Math.max(1, Math.min(20, Math.trunc(input.limit)));
    // Hosted businesses text from LobbyStack's shared number, so a number only has to take calls;
    // `sms` asks for numbers that also text, for a self-hosted business that texts from its own.
    const query = formBody({
      VoiceEnabled: "true",
      SmsEnabled: input.sms ? "true" : undefined,
      PageSize: String(limit),
      AreaCode: input.areaCode && /^\d+$/.test(input.areaCode) ? String(Number(input.areaCode)) : undefined,
      InLocality: input.city,
      InRegion: input.regionCode,
      InPostalCode: input.postalCode,
    });
    const { available_phone_numbers: numbers = [] } = await this.request<{ available_phone_numbers?: TwilioAvailablePhoneNumberPayload[] }>(
      "GET",
      `${this.accountBase}/AvailablePhoneNumbers/${encodeURIComponent(input.countryCode)}/${kindSegment}.json?${query}`,
    );
    // Twilio returns capability keys as "SMS"/"MMS"/"voice", while its TypeScript
    // types use lowercase. Read both so real inventory is not filtered out.
    return numbers
      .slice(0, limit)
      .map((number) => {
        const capabilities = number.capabilities ?? {};
        const sms = Boolean(capabilities.sms ?? capabilities.SMS);
        const voice = Boolean(capabilities.voice ?? capabilities.VOICE);
        return {
          phoneE164: number.phone_number,
          ...(number.locality ? { locality: number.locality } : {}),
          ...(number.region ? { region: number.region } : {}),
          countryCode: input.countryCode.toUpperCase(),
          capabilities: { sms, voice },
        };
      })
      .filter((number) => number.capabilities.voice && (!input.sms || number.capabilities.sms));
  }

  /** Some countries sell numbers only under an approved regulatory bundle, and some also need an address on file. */
  async purchasePhoneNumber(input: { e164: string; friendlyName: string; smsUrl: string; statusCallbackUrl: string; bundleSid?: string; addressSid?: string }): Promise<{ providerPhoneId: string; e164: string; smsUrl?: string }> {
    assertCertificationOperationAllowed();
    const number = await this.request<TwilioIncomingPhoneNumberPayload>(
      "POST",
      `${this.accountBase}/IncomingPhoneNumbers.json`,
      formBody({
        PhoneNumber: input.e164,
        FriendlyName: input.friendlyName,
        SmsUrl: input.smsUrl,
        SmsMethod: "POST",
        StatusCallback: input.statusCallbackUrl,
        StatusCallbackMethod: "POST",
        BundleSid: input.bundleSid,
        AddressSid: input.addressSid,
      }),
    );
    return { providerPhoneId: number.sid, e164: number.phone_number, ...(number.sms_url ? { smsUrl: number.sms_url } : {}) };
  }

  /**
   * What Twilio charges this account each month for a number of this kind in
   * this country, in US cents: its current price, with any discount the
   * account has. Throws when Twilio sells no number of the kind there, or
   * prices it in another currency.
   */
  async getPhoneNumberMonthlyPrice(input: { countryCode: string; kind: "local" | "mobile" | "toll_free" }): Promise<{ monthlyCents: number }> {
    const country = await this.request<TwilioCountryPricingPayload>(
      "GET",
      `${PRICING_BASE}/PhoneNumbers/Countries/${encodeURIComponent(input.countryCode.toUpperCase())}`,
    );
    const numberType = input.kind === "toll_free" ? "toll free" : input.kind;
    const price = country.phone_number_prices?.find((entry) => entry.number_type?.toLowerCase() === numberType);
    const amount = finiteNumber(String(price?.current_price ?? price?.base_price ?? ""));
    if (amount === undefined || amount < 0) throw new Error(`Twilio has no monthly price for ${input.kind} numbers in ${input.countryCode.toUpperCase()}.`);
    if (normalizedUnit(country.price_unit) !== "usd") throw new Error(`Twilio prices numbers in ${input.countryCode.toUpperCase()} in ${country.price_unit}, not US dollars.`);
    return { monthlyCents: Math.round(amount * 100) };
  }

  async findOwnedPhoneNumber(input: { e164: string }): Promise<{ providerPhoneId: string; e164: string; friendlyName?: string } | null> {
    const query = formBody({ PhoneNumber: input.e164, PageSize: "1" });
    const { incoming_phone_numbers: numbers = [] } = await this.request<{ incoming_phone_numbers?: TwilioIncomingPhoneNumberPayload[] }>(
      "GET",
      `${this.accountBase}/IncomingPhoneNumbers.json?${query}`,
    );
    const number = numbers[0];
    return number ? { providerPhoneId: number.sid, e164: number.phone_number, ...(number.friendly_name ? { friendlyName: number.friendly_name } : {}) } : null;
  }

  /**
   * Every number on the account, page by page. Twilio reports no total, so
   * each page must carry the page index after the last one, and every page
   * before the last must be full. Throws on a failed, short or out-of-order
   * page, or a number listed twice, rather than return part of the list.
   */
  async listOwnedPhoneNumbers(): Promise<OwnedNumberList> {
    const numbers = new Map<string, string>();
    let nextUrl: string | null = `${this.accountBase}/IncomingPhoneNumbers.json?PageSize=${OWNED_NUMBERS_PAGE_SIZE}`;
    for (let index = 0; nextUrl; index += 1) {
      const payload: TwilioOwnedNumbersPagePayload = await this.request<TwilioOwnedNumbersPagePayload>("GET", nextUrl);
      if (payload.page !== index) throw new Error(`Twilio answered page ${String(payload.page)} of the account's numbers where page ${index} was due.`);
      const instances = payload.incoming_phone_numbers ?? [];
      for (const number of instances) {
        if (typeof number.sid !== "string" || !number.sid || typeof number.phone_number !== "string" || !number.phone_number) throw new Error(`Twilio listed a number without its SID or phone number on page ${index}.`);
        if (numbers.has(number.sid)) throw new Error(`Twilio listed number ${number.sid} twice.`);
        numbers.set(number.sid, number.phone_number);
      }
      if (!payload.next_page_uri) break;
      if (instances.length !== OWNED_NUMBERS_PAGE_SIZE) throw new Error(`Twilio answered ${instances.length} numbers on page ${index} of ${OWNED_NUMBERS_PAGE_SIZE}, with more pages after it.`);
      if (index + 1 >= OWNED_NUMBERS_MAX_PAGES) throw new Error(`The account has more than ${OWNED_NUMBERS_MAX_PAGES} pages of numbers.`);
      nextUrl = new URL(payload.next_page_uri, API_BASE).toString();
    }
    return { numbers: [...numbers].map(([providerPhoneId, e164]) => ({ providerPhoneId, e164 })), reportedTotal: null };
  }

  /**
   * Fetches an Elastic SIP trunk. Twilio answers 404 (error 20404) when the
   * account has no such trunk, as for another account's credentials, and 401
   * when the credentials are wrong.
   */
  async fetchSipTrunk(input: { trunkSid: string }): Promise<void> {
    await this.request<unknown>("GET", `${TRUNKING_BASE}/Trunks/${encodeURIComponent(input.trunkSid)}`);
  }

  /** Routes the number's calls through an Elastic SIP trunk (to GPT-Live) instead of its voice URL. */
  async addNumberToSipTrunk(input: { trunkSid: string; providerPhoneId: string }): Promise<void> {
    assertCertificationOperationAllowed();
    const number = await onNumber(input.providerPhoneId, () =>
      this.request<TwilioIncomingPhoneNumberPayload>("GET", this.incomingPhoneNumberUrl(input.providerPhoneId)),
    );
    if (number.trunk_sid === input.trunkSid) return;
    await this.request<unknown>(
      "POST",
      `${TRUNKING_BASE}/Trunks/${encodeURIComponent(input.trunkSid)}/PhoneNumbers`,
      formBody({ PhoneNumberSid: input.providerPhoneId }),
    );
  }
}
