import twilio from "twilio";

import { assertCertificationRecipient, assertCertificationOperationAllowed } from "@lobbystack/shared";

import { CarrierNumberMissingError, type AvailablePhoneNumber, type CallPricing, type LineType, type MessagePricing, type OwnedNumberList } from "../telephony/types";

// Twilio's largest page.
const OWNED_NUMBERS_PAGE_SIZE = 1000;
const OWNED_NUMBERS_MAX_PAGES = 100;

export type TwilioProviderConfig = {
  accountSid: string;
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

export type TwilioCallLeg = { sid: string; status: string; direction: string; trunkSid: string | null; phoneNumberSid: string | null; parentCallSid: string | null; startTime: Date | null };

export const TWILIO_ENDED_CALL_STATUSES: ReadonlySet<string> = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

function callLeg(call: { sid: string; status: string; direction: string; trunkSid?: string | null; phoneNumberSid?: string | null; parentCallSid?: string | null; startTime?: Date | null }): TwilioCallLeg {
  return { sid: call.sid, status: call.status, direction: call.direction, trunkSid: call.trunkSid ?? null, phoneNumberSid: call.phoneNumberSid ?? null, parentCallSid: call.parentCallSid ?? null, startTime: call.startTime ?? null };
}

function twilioHttpStatus(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
}

export class TwilioProvider {
  private readonly client: ReturnType<typeof twilio>;

  constructor(config: TwilioProviderConfig) {
    this.client = config.apiKeySid
      ? twilio(config.apiKeySid, config.apiKeySecret, { accountSid: config.accountSid })
      : twilio(config.accountSid, config.authToken);
  }

  async sendSms(input: { to: string; from: string; body: string; statusCallback?: string }): Promise<{ providerMessageId: string }> {
    assertCertificationRecipient("phone", input.to);
    const message = await this.client.messages.create({ to: input.to, from: input.from, body: input.body, ...(input.statusCallback ? { statusCallback: input.statusCallback } : {}) });
    return { providerMessageId: message.sid };
  }

  async getMessagePricing(input: { providerMessageId: string }): Promise<TwilioMessagePricing> {
    const message = await this.client.messages(input.providerMessageId).fetch();
    const providerPrice = finiteNumber(message.price);
    const providerPriceUnit = normalizedUnit(message.priceUnit);
    const providerNumSegments = finiteNumber(message.numSegments);
    return {
      ...(message.dateUpdated ? { providerUpdatedAt: message.dateUpdated.toISOString() } : {}),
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
    const calls = await this.client.calls.list({ ...(input.from ? { from: input.from } : {}), startTimeAfter: after, startTimeBefore: before, limit: 50 });
    let best: { sid: string; distance: number } | undefined;
    for (const call of calls) {
      if (!call.startTime || call.direction !== "trunking-originating" || call.trunkSid !== input.trunkSid) continue;
      const distance = Math.abs(call.startTime.getTime() - input.near.getTime());
      if (distance > windowMs) continue;
      if (!best || distance < best.distance) best = { sid: call.sid, distance };
    }
    return best?.sid;
  }

  /** A call's fields that say where it came from and whether it's still going. Undefined when the account has no such call. */
  async getCallLeg(input: { providerCallId: string }): Promise<TwilioCallLeg | undefined> {
    try {
      return callLeg(await this.client.calls(input.providerCallId).fetch());
    } catch (error) {
      if (twilioHttpStatus(error) === 404) return undefined;
      throw error;
    }
  }

  /** The calls Twilio started from `parentCallId`, such as the leg a SIP REFER dials. */
  async listChildCalls(input: { parentCallId: string }): Promise<TwilioCallLeg[]> {
    return (await this.client.calls.list({ parentCallSid: input.parentCallId, limit: 20 })).map(callLeg);
  }

  /**
   * Ends a call: `completed` hangs up one in progress, `canceled` stops one
   * still queued or ringing. Returns false when the call had already ended.
   */
  async endCall(input: { providerCallId: string; status: "completed" | "canceled" }): Promise<boolean> {
    try {
      await this.client.calls(input.providerCallId).update({ status: input.status });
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
    const calls = await this.client.calls.list({ from: input.from, startTimeAfter: new Date(input.near.getTime() - windowMs), startTimeBefore: new Date(input.near.getTime() + windowMs), limit: 50 });
    return calls
      .filter((call) => call.startTime && call.direction === "inbound" && input.dialled.includes(call.to))
      .sort((a, b) => Math.abs(a.startTime.getTime() - input.near.getTime()) - Math.abs(b.startTime.getTime() - input.near.getTime()))[0]?.sid;
  }

  /**
   * A call's price with every leg it dialled, which Twilio prices apart. Legs
   * that never connected have no price. Without the full total this returns no
   * cost, so the job tries again once Twilio has priced each leg.
   */
  async getCallTreePricing(input: { providerCallId: string }): Promise<TwilioCallPricing> {
    const [call, children] = await Promise.all([this.client.calls(input.providerCallId).fetch(), this.client.calls.list({ parentCallSid: input.providerCallId, limit: 20 })]);
    const prices = [call, ...children.filter((child) => child.status === "completed")].map((leg) => finiteNumber(leg.price));
    const providerPriceUnit = normalizedUnit(call.priceUnit);
    const providerPrice = prices.every((price) => price !== undefined) ? prices.reduce<number>((total, price) => total + (price ?? 0), 0) : undefined;
    return {
      ...(call.dateUpdated ? { providerUpdatedAt: call.dateUpdated.toISOString() } : {}),
      ...(providerPrice !== undefined ? { providerPrice } : {}),
      ...(providerPriceUnit !== undefined ? { providerPriceUnit } : {}),
      ...(providerPrice !== undefined && providerPriceUnit === "usd" ? { providerCostUsd: Math.abs(providerPrice) } : {}),
    };
  }

  async getCallPricing(input: { providerCallId: string }): Promise<TwilioCallPricing> {
    const call = await this.client.calls(input.providerCallId).fetch();
    const providerPrice = finiteNumber(call.price);
    const providerPriceUnit = normalizedUnit(call.priceUnit);
    return {
      ...(call.dateUpdated ? { providerUpdatedAt: call.dateUpdated.toISOString() } : {}),
      ...(providerPrice !== undefined ? { providerPrice } : {}),
      ...(providerPriceUnit !== undefined ? { providerPriceUnit } : {}),
      ...(providerPrice !== undefined && providerPriceUnit === "usd" ? { providerCostUsd: Math.abs(providerPrice) } : {}),
    };
  }

  /** Where a call came from, as Twilio recorded it: the account, direction, trunk and number it reached. */
  async getCallOrigin(input: { providerCallId: string }): Promise<TwilioCallOrigin> {
    const call = await this.client.calls(input.providerCallId).fetch();
    return {
      accountSid: call.accountSid,
      direction: call.direction,
      trunkSid: call.trunkSid || null,
      phoneNumberSid: call.phoneNumberSid || null,
      startedAt: call.startTime ?? call.dateCreated ?? null,
    };
  }

  async releasePhoneNumber(input: { providerPhoneId: string }): Promise<void> {
    assertCertificationOperationAllowed();
    // Every call here is on the number itself.
    await onNumber(input.providerPhoneId, async () => {
      const number = this.client.incomingPhoneNumbers(input.providerPhoneId);
      try {
        await number.remove();
        return;
      } catch (error) {
        if (!isEmergencyAddressReleaseError(error)) throw error;
      }
      await number.update({ emergencyStatus: "Inactive" });
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await number.fetch();
        if (current.emergencyStatus !== "Active" && current.emergencyAddressStatus !== "pending-unregistration") break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await number.update({ emergencyAddressSid: "" });
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await number.fetch();
        if (!current.emergencyAddressSid || current.emergencyAddressStatus === "unregistered") break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await number.remove();
    });
  }

  async verifyPhone(input: { to: string; serviceSid: string; locale?: string }): Promise<{ verificationSid: string; status: string }> {
    assertCertificationRecipient("phone", input.to);
    const verification = await this.client.verify.v2.services(input.serviceSid).verifications.create({ to: input.to, channel: "sms", ...(input.locale ? { locale: input.locale } : {}) });
    return { verificationSid: verification.sid, status: verification.status };
  }

  /** Twilio Verify's answer to a code: "approved" when it matches, "pending" when it doesn't. */
  async checkPhoneVerification(input: { to: string; code: string; serviceSid: string }): Promise<string> {
    const check = await this.client.verify.v2.services(input.serviceSid).verificationChecks.create({ to: input.to, code: input.code });
    return check.status;
  }

  /** The line type from Twilio Lookup (mobile, landline, fixedVoip, nonFixedVoip, …), or null when Lookup doesn't know. */
  async lookupLineType(phoneE164: string): Promise<LineType | string | null> {
    const result = await this.client.lookups.v2.phoneNumbers(phoneE164).fetch({ fields: "line_type_intelligence" });
    const type = (result.lineTypeIntelligence as { type?: unknown } | null | undefined)?.type;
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
    const number = await onNumber(input.providerPhoneId, () => this.client.incomingPhoneNumbers(input.providerPhoneId).fetch());
    if (number.trunkSid) await this.client.trunking.v1.trunks(number.trunkSid).phoneNumbers(input.providerPhoneId).remove();
    await onNumber(input.providerPhoneId, () => this.client.incomingPhoneNumbers(input.providerPhoneId).update({ voiceUrl: input.fallbackUrl, voiceMethod: "POST", voiceFallbackUrl: input.errorUrl ?? "", voiceFallbackMethod: "POST" }));
  }

  async listAvailablePhoneNumbers(input: { countryCode: string; kind: "local" | "mobile" | "toll_free"; areaCode?: string; city?: string; regionCode?: string; postalCode?: string; sms?: boolean; limit: number }): Promise<AvailablePhoneNumber[]> {
    const collection = this.client.availablePhoneNumbers(input.countryCode);
    // Hosted businesses text from LobbyStack's shared number, so a number only has to take calls;
    // `sms` asks for numbers that also text, for a self-hosted business that texts from its own.
    const filters = { voiceEnabled: true, ...(input.sms ? { smsEnabled: true } : {}), limit: Math.max(1, Math.min(20, Math.trunc(input.limit))), ...(input.areaCode && /^\d+$/.test(input.areaCode) ? { areaCode: Number(input.areaCode) } : {}), ...(input.city ? { inLocality: input.city } : {}), ...(input.regionCode ? { inRegion: input.regionCode } : {}), ...(input.postalCode ? { inPostalCode: input.postalCode } : {}) };
    const numbers = input.kind === "toll_free" ? await collection.tollFree.list(filters) : input.kind === "mobile" ? await collection.mobile.list(filters) : await collection.local.list(filters);
    // Twilio returns capability keys as "SMS"/"MMS"/"voice", while its TypeScript
    // types use lowercase. Read both so real inventory is not filtered out.
    return numbers
      .map((number) => {
        const capabilities = (number.capabilities ?? {}) as Record<string, boolean | undefined>;
        const sms = Boolean(capabilities.sms ?? capabilities.SMS);
        const voice = Boolean(capabilities.voice ?? capabilities.VOICE);
        return { phoneE164: number.phoneNumber, ...(number.locality ? { locality: number.locality } : {}), ...(number.region ? { region: number.region } : {}), countryCode: input.countryCode.toUpperCase(), capabilities: { sms, voice } };
      })
      .filter((number) => number.capabilities.voice && (!input.sms || number.capabilities.sms));
  }

  /** Some countries sell numbers only under an approved regulatory bundle, and some also need an address on file. */
  async purchasePhoneNumber(input: { e164: string; friendlyName: string; smsUrl: string; statusCallbackUrl: string; bundleSid?: string; addressSid?: string }): Promise<{ providerPhoneId: string; e164: string; smsUrl?: string }> {
    assertCertificationOperationAllowed();
    const number = await this.client.incomingPhoneNumbers.create({ phoneNumber: input.e164, friendlyName: input.friendlyName, smsUrl: input.smsUrl, smsMethod: "POST", statusCallback: input.statusCallbackUrl, statusCallbackMethod: "POST", ...(input.bundleSid ? { bundleSid: input.bundleSid } : {}), ...(input.addressSid ? { addressSid: input.addressSid } : {}) });
    return { providerPhoneId: number.sid, e164: number.phoneNumber, ...(number.smsUrl ? { smsUrl: number.smsUrl } : {}) };
  }

  /**
   * What Twilio charges this account each month for a number of this kind in
   * this country, in US cents: its current price, with any discount the
   * account has. Throws when Twilio sells no number of the kind there, or
   * prices it in another currency.
   */
  async getPhoneNumberMonthlyPrice(input: { countryCode: string; kind: "local" | "mobile" | "toll_free" }): Promise<{ monthlyCents: number }> {
    const country = await this.client.pricing.v1.phoneNumbers.countries(input.countryCode.toUpperCase()).fetch();
    const numberType = input.kind === "toll_free" ? "toll free" : input.kind;
    const price = country.phoneNumberPrices?.find((entry) => entry.numberType?.toLowerCase() === numberType);
    // The SDK passes Twilio's decimal strings through as they came.
    const amount = finiteNumber(String(price?.currentPrice ?? price?.basePrice ?? ""));
    if (amount === undefined || amount < 0) throw new Error(`Twilio has no monthly price for ${input.kind} numbers in ${input.countryCode.toUpperCase()}.`);
    if (normalizedUnit(country.priceUnit) !== "usd") throw new Error(`Twilio prices numbers in ${input.countryCode.toUpperCase()} in ${country.priceUnit}, not US dollars.`);
    return { monthlyCents: Math.round(amount * 100) };
  }

  async findOwnedPhoneNumber(input: { e164: string }): Promise<{ providerPhoneId: string; e164: string; friendlyName?: string } | null> {
    const number = (await this.client.incomingPhoneNumbers.list({ phoneNumber: input.e164, limit: 1 }))[0];
    return number ? { providerPhoneId: number.sid, e164: number.phoneNumber, ...(number.friendlyName ? { friendlyName: number.friendlyName } : {}) } : null;
  }

  /**
   * Every number on the account, page by page. Twilio reports no total, so
   * each page must carry the page index after the last one, and every page
   * before the last must be full. Throws on a failed, short or out-of-order
   * page, or a number listed twice, rather than return part of the list.
   */
  async listOwnedPhoneNumbers(): Promise<OwnedNumberList> {
    const numbers = new Map<string, string>();
    let page = await this.client.incomingPhoneNumbers.page({ pageSize: OWNED_NUMBERS_PAGE_SIZE });
    for (let index = 0; ; index += 1) {
      if (page._payload.page !== index) throw new Error(`Twilio answered page ${String(page._payload.page)} of the account's numbers where page ${index} was due.`);
      for (const number of page.instances) {
        if (typeof number.sid !== "string" || !number.sid || typeof number.phoneNumber !== "string" || !number.phoneNumber) throw new Error(`Twilio listed a number without its SID or phone number on page ${index}.`);
        if (numbers.has(number.sid)) throw new Error(`Twilio listed number ${number.sid} twice.`);
        numbers.set(number.sid, number.phoneNumber);
      }
      if (!page.nextPageUrl) break;
      if (page.instances.length !== OWNED_NUMBERS_PAGE_SIZE) throw new Error(`Twilio answered ${page.instances.length} numbers on page ${index} of ${OWNED_NUMBERS_PAGE_SIZE}, with more pages after it.`);
      if (index + 1 >= OWNED_NUMBERS_MAX_PAGES) throw new Error(`The account has more than ${OWNED_NUMBERS_MAX_PAGES} pages of numbers.`);
      page = await this.client.incomingPhoneNumbers.getPage(page.nextPageUrl);
    }
    return { numbers: [...numbers].map(([providerPhoneId, e164]) => ({ providerPhoneId, e164 })), reportedTotal: null };
  }

  /**
   * Fetches an Elastic SIP trunk. Twilio answers 404 (error 20404) when the
   * account has no such trunk, as for another account's credentials, and 401
   * when the credentials are wrong.
   */
  async fetchSipTrunk(input: { trunkSid: string }): Promise<void> {
    await this.client.trunking.v1.trunks(input.trunkSid).fetch();
  }

  /** Routes the number's calls through an Elastic SIP trunk (to GPT-Live) instead of its voice URL. */
  async addNumberToSipTrunk(input: { trunkSid: string; providerPhoneId: string }): Promise<void> {
    assertCertificationOperationAllowed();
    const number = await onNumber(input.providerPhoneId, () => this.client.incomingPhoneNumbers(input.providerPhoneId).fetch());
    if (number.trunkSid === input.trunkSid) return;
    await this.client.trunking.v1.trunks(input.trunkSid).phoneNumbers.create({ phoneNumberSid: input.providerPhoneId });
  }
}
