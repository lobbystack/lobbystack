import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getTwilioProviderErrorCode, TwilioProvider } from "./twilioProvider";
import { CarrierNumberMissingError } from "../telephony/types";

const fetchMock = vi.fn<typeof fetch>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status: number, message: string, code?: number): Response {
  return jsonResponse({ status, message, ...(code !== undefined ? { code } : {}) }, status);
}

function provider(): TwilioProvider {
  return new TwilioProvider({ accountSid: "AC_test", authToken: "secret" });
}

function callRequest(index = 0) {
  const [url, init] = fetchMock.mock.calls[index]!;
  return {
    url: new URL(String(url)),
    method: init?.method ?? "GET",
    headers: init?.headers as Record<string, string>,
    body: init?.body instanceof URLSearchParams ? Object.fromEntries(init.body.entries()) : undefined,
  };
}

describe("TwilioProvider phone provisioning", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("blocks unapproved sends and inventory mutations during certification", async () => {
    vi.stubEnv("LOBBYSTACK_CERTIFICATION_MODE", "true");
    vi.stubEnv("LOBBYSTACK_CERTIFICATION_PHONES", "+14165550123");
    const client = provider();
    await expect(client.sendSms({ to: "+14165550999", from: "+14165550100", body: "fixture" })).rejects.toThrow("CERTIFICATION_RECIPIENT_BLOCKED");
    await expect(client.verifyPhone({ to: "+14165550999", serviceSid: "fixture" })).rejects.toThrow("CERTIFICATION_RECIPIENT_BLOCKED");
    await expect(client.releasePhoneNumber({ providerPhoneId: "fixture" })).rejects.toThrow("CERTIFICATION_OPERATION_BLOCKED");
    await expect(client.addNumberToSipTrunk({ trunkSid: "fixture", providerPhoneId: "fixture" })).rejects.toThrow("CERTIFICATION_OPERATION_BLOCKED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("authenticates a restricted REST key with the owning account", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ sid: "SM123" }));
    const client = new TwilioProvider({ accountSid: "ACowner", apiKeySid: "SKrestricted", apiKeySecret: "restricted-secret" });
    await expect(client.sendSms({ to: "+14165550100", from: "+14165550199", body: "Alert", statusCallback: "https://app.test/status" })).resolves.toEqual({ providerMessageId: "SM123" });
    const req = callRequest(0);
    expect(req.method).toBe("POST");
    expect(req.url.toString()).toBe("https://api.twilio.com/2010-04-01/Accounts/ACowner/Messages.json");
    expect(req.headers.authorization).toBe(`Basic ${Buffer.from("SKrestricted:restricted-secret").toString("base64")}`);
    expect(req.body).toEqual({ To: "+14165550100", From: "+14165550199", Body: "Alert", StatusCallback: "https://app.test/status" });
  });

  it("reads SMS pricing fields from the message resource", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ sid: "SM1", price: "-0.0079", price_unit: "USD", num_segments: "2", date_updated: "Thu, 01 Oct 2026 12:00:00 +0000" }));
    await expect(provider().getMessagePricing({ providerMessageId: "SM1" })).resolves.toEqual({
      providerUpdatedAt: "2026-10-01T12:00:00.000Z",
      providerPrice: -0.0079,
      providerPriceUnit: "usd",
      providerCostUsd: 0.0079,
      providerNumSegments: 2,
    });
  });

  it("requests numbers that take calls, texting or not, and normalizes Twilio's uppercase capability keys", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      available_phone_numbers: [
        { phone_number: "+14165550100", locality: "Toronto", region: "ON", capabilities: { SMS: true, voice: true } },
        { phone_number: "+14165550101", capabilities: { SMS: false, voice: true } },
        { phone_number: "+14165550102", capabilities: { SMS: true, voice: false } },
      ],
    }));
    const result = await provider().listAvailablePhoneNumbers({ countryCode: "ca", kind: "local", areaCode: "416", limit: 50 });
    const req = callRequest(0);
    expect(req.url.pathname).toBe("/2010-04-01/Accounts/AC_test/AvailablePhoneNumbers/ca/Local.json");
    expect(req.url.searchParams.get("AreaCode")).toBe("416");
    expect(req.url.searchParams.get("VoiceEnabled")).toBe("true");
    expect(req.url.searchParams.get("PageSize")).toBe("20");
    expect(req.url.searchParams.has("SmsEnabled")).toBe(false);
    expect(result).toEqual([
      { phoneE164: "+14165550100", locality: "Toronto", region: "ON", countryCode: "CA", capabilities: { sms: true, voice: true } },
      { phoneE164: "+14165550101", countryCode: "CA", capabilities: { sms: false, voice: true } },
    ]);
  });

  it("purchases and can reconcile an already-owned number", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ sid: "PN123", phone_number: "+14165550100", sms_url: "https://app.test/sms", voice_url: "https://app.test/voice" }))
      .mockResolvedValueOnce(jsonResponse({ incoming_phone_numbers: [{ sid: "PN123", phone_number: "+14165550100", friendly_name: "LobbyStack" }] }));
    const client = provider();
    expect(await client.purchasePhoneNumber({ e164: "+14165550100", friendlyName: "LobbyStack", smsUrl: "https://app.test/sms", statusCallbackUrl: "https://app.test/status" })).toEqual({ providerPhoneId: "PN123", e164: "+14165550100", smsUrl: "https://app.test/sms" });
    expect(callRequest(0).body).toEqual({
      PhoneNumber: "+14165550100",
      FriendlyName: "LobbyStack",
      SmsUrl: "https://app.test/sms",
      SmsMethod: "POST",
      StatusCallback: "https://app.test/status",
      StatusCallbackMethod: "POST",
    });
    expect(await client.findOwnedPhoneNumber({ e164: "+14165550100" })).toEqual({ providerPhoneId: "PN123", e164: "+14165550100", friendlyName: "LobbyStack" });
    expect(callRequest(1).url.searchParams.get("PhoneNumber")).toBe("+14165550100");
  });

  it("lists mobile inventory and buys a number under its regulatory bundle and address", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ available_phone_numbers: [{ phone_number: "+61491570006", capabilities: { SMS: true, voice: true } }] }))
      .mockResolvedValueOnce(jsonResponse({ sid: "PN456", phone_number: "+61491570006" }));
    const client = provider();
    expect(await client.listAvailablePhoneNumbers({ countryCode: "AU", kind: "mobile", limit: 10 })).toEqual([{ phoneE164: "+61491570006", countryCode: "AU", capabilities: { sms: true, voice: true } }]);
    expect(callRequest(0).url.pathname).toBe("/2010-04-01/Accounts/AC_test/AvailablePhoneNumbers/AU/Mobile.json");
    await client.purchasePhoneNumber({ e164: "+61491570006", friendlyName: "LobbyStack", smsUrl: "https://app.test/sms", statusCallbackUrl: "https://app.test/status", bundleSid: "BU123", addressSid: "AD123" });
    expect(callRequest(1).body).toMatchObject({ PhoneNumber: "+61491570006", BundleSid: "BU123", AddressSid: "AD123" });
  });

  it("starts Verify, checks codes, and queries Lookup v2 line type", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ sid: "VE123", status: "pending" }))
      .mockResolvedValueOnce(jsonResponse({ status: "approved" }))
      .mockResolvedValueOnce(jsonResponse({ line_type_intelligence: { type: "mobile" } }));
    const client = provider();
    expect(await client.verifyPhone({ to: "+14165550100", serviceSid: "VA123" })).toEqual({ verificationSid: "VE123", status: "pending" });
    expect(callRequest(0).url.toString()).toBe("https://verify.twilio.com/v2/Services/VA123/Verifications");
    expect(callRequest(0).body).toEqual({ To: "+14165550100", Channel: "sms" });

    expect(await client.checkPhoneVerification({ to: "+14165550100", code: "123456", serviceSid: "VA123" })).toBe("approved");
    expect(callRequest(1).url.toString()).toBe("https://verify.twilio.com/v2/Services/VA123/VerificationCheck");
    expect(callRequest(1).body).toEqual({ To: "+14165550100", Code: "123456" });

    expect(await client.lookupLineType("+14165550100")).toBe("mobile");
    expect(callRequest(2).url.toString()).toBe("https://lookups.twilio.com/v2/PhoneNumbers/%2B14165550100?Fields=line_type_intelligence");
  });

  it("removes emergency configuration before retrying release", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(400, "Remove the emergency address before release."))
      .mockResolvedValueOnce(jsonResponse({ sid: "PN123" }))
      .mockResolvedValueOnce(jsonResponse({ emergency_status: "Inactive", emergency_address_sid: null, emergency_address_status: "unregistered" }))
      .mockResolvedValueOnce(jsonResponse({ sid: "PN123" }))
      .mockResolvedValueOnce(jsonResponse({ emergency_status: "Inactive", emergency_address_sid: null, emergency_address_status: "unregistered" }))
      .mockResolvedValueOnce(jsonResponse(undefined, 204));
    await provider().releasePhoneNumber({ providerPhoneId: "PN123" });
    expect(callRequest(0).method).toBe("DELETE");
    expect(callRequest(1).body).toEqual({ EmergencyStatus: "Inactive" });
    expect(callRequest(3).body).toEqual({ EmergencyAddressSid: "" });
    expect(callRequest(5).method).toBe("DELETE");
  });

  it("reports a number the account no longer has, and only that number, as missing", async () => {
    const notFound = () => errorResponse(404, "The requested resource was not found", 20404);

    fetchMock.mockResolvedValueOnce(notFound());
    await expect(provider().releasePhoneNumber({ providerPhoneId: "PN404" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", carrier: "twilio", providerPhoneId: "PN404" });
    fetchMock.mockResolvedValueOnce(notFound());
    await expect(provider().routeNumber({ providerPhoneId: "PN404", trunkSid: "TK1", mode: "fallback", fallbackUrl: "https://example.test/voice" })).rejects.toBeInstanceOf(CarrierNumberMissingError);
    fetchMock.mockResolvedValueOnce(notFound());
    await expect(provider().addNumberToSipTrunk({ trunkSid: "TK1", providerPhoneId: "PN404" })).rejects.toBeInstanceOf(CarrierNumberMissingError);

    // A missing trunk answers 404 too, and isn't the number.
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ sid: "PN1", phone_number: "+14165550100", trunk_sid: null }))
      .mockResolvedValueOnce(notFound());
    await expect(provider().addNumberToSipTrunk({ trunkSid: "TK404", providerPhoneId: "PN1" })).rejects.not.toBeInstanceOf(CarrierNumberMissingError);

    // Nor is any other error on the number.
    fetchMock.mockResolvedValueOnce(errorResponse(500, "Server error"));
    await expect(provider().releasePhoneNumber({ providerPhoneId: "PN1" })).rejects.toThrow("Server error");
  });

  it("detaches a number from its SIP trunk when switching to fallback routing", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ sid: "PN1", phone_number: "+14165550100", trunk_sid: "TK1" }))
      .mockResolvedValueOnce(jsonResponse(undefined, 204))
      .mockResolvedValueOnce(jsonResponse({ sid: "PN1" }));
    await provider().routeNumber({ providerPhoneId: "PN1", trunkSid: "TK1", mode: "fallback", fallbackUrl: "https://example.test/voice", errorUrl: "https://example.test/error" });
    expect(callRequest(1).method).toBe("DELETE");
    expect(callRequest(1).url.toString()).toBe("https://trunking.twilio.com/v1/Trunks/TK1/PhoneNumbers/PN1");
    expect(callRequest(2).method).toBe("POST");
    expect(callRequest(2).body).toEqual({
      VoiceUrl: "https://example.test/voice",
      VoiceMethod: "POST",
      VoiceFallbackUrl: "https://example.test/error",
      VoiceFallbackMethod: "POST",
    });
  });

  it("fetches the SIP trunk that confirms the account", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ sid: "TK1" }));
    await provider().fetchSipTrunk({ trunkSid: "TK1" });
    expect(callRequest(0).url.toString()).toBe("https://trunking.twilio.com/v1/Trunks/TK1");
    fetchMock.mockResolvedValueOnce(errorResponse(404, "The requested resource was not found", 20404));
    // A missing trunk is a plain error, never a missing number.
    await expect(provider().fetchSipTrunk({ trunkSid: "TK404" })).rejects.not.toBeInstanceOf(CarrierNumberMissingError);
  });

  it("preserves actionable purchase error codes", () => {
    expect(getTwilioProviderErrorCode({ code: 21422 })).toBe(21422);
    expect(getTwilioProviderErrorCode({ code: 21404 })).toBe(21404);
    expect(getTwilioProviderErrorCode({ code: 500 })).toBeUndefined();
  });
});

describe("TwilioProvider number pricing", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads the account's current monthly price for the kind of number, in US cents", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ price_unit: "USD", phone_number_prices: [{ number_type: "local", base_price: "3.40", current_price: "3.25" }, { number_type: "toll free", base_price: "4.50", current_price: "4.50" }] }))
      .mockResolvedValueOnce(jsonResponse({ price_unit: "USD", phone_number_prices: [{ number_type: "local", base_price: "3.40", current_price: "3.25" }, { number_type: "toll free", base_price: "4.50", current_price: "4.50" }] }));
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "ca", kind: "local" })).resolves.toEqual({ monthlyCents: 325 });
    expect(callRequest(0).url.toString()).toBe("https://pricing.twilio.com/v1/PhoneNumbers/Countries/CA");
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "CA", kind: "toll_free" })).resolves.toEqual({ monthlyCents: 450 });
  });

  it("refuses a kind Twilio doesn't price there, or a price in another currency", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ price_unit: "USD", phone_number_prices: [{ number_type: "local", base_price: "3.40", current_price: "3.40" }] }));
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "GB", kind: "mobile" })).rejects.toThrow("Twilio has no monthly price for mobile numbers in GB.");
    fetchMock.mockResolvedValueOnce(jsonResponse({ price_unit: "EUR", phone_number_prices: [{ number_type: "mobile", base_price: "3.40", current_price: "3.40" }] }));
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "GB", kind: "mobile" })).rejects.toThrow("not US dollars");
  });
});

describe("TwilioProvider owned numbers", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  /** One page of Twilio's IncomingPhoneNumbers list, `count` numbers long from `first`. */
  const twilioPage = (index: number, first: number, count: number, next: boolean) => ({
    page: index,
    page_size: 1000,
    incoming_phone_numbers: Array.from({ length: count }, (_, offset) => ({ sid: `PN${first + offset}`, phone_number: `+1416555${String(first + offset).padStart(4, "0")}` })),
    next_page_uri: next ? `/2010-04-01/Accounts/AC_test/IncomingPhoneNumbers.json?PageSize=1000&Page=${index + 1}` : null,
  });

  const queuePages = (...pages: Array<ReturnType<typeof twilioPage> | Error>) => {
    fetchMock.mockReset();
    for (const page of pages) {
      if (page instanceof Error) fetchMock.mockRejectedValueOnce(page);
      else fetchMock.mockResolvedValueOnce(jsonResponse(page));
    }
  };

  it("reads every page of the account's numbers", async () => {
    queuePages(twilioPage(0, 0, 1000, true), twilioPage(1, 1000, 1000, true), twilioPage(2, 2000, 3, false));
    const owned = await provider().listOwnedPhoneNumbers();
    expect(owned.reportedTotal).toBeNull();
    expect(owned.numbers).toHaveLength(2003);
    expect(owned.numbers[2002]).toEqual({ providerPhoneId: "PN2002", e164: "+14165552002" });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://api.twilio.com/2010-04-01/Accounts/AC_test/IncomingPhoneNumbers.json?PageSize=1000",
      "https://api.twilio.com/2010-04-01/Accounts/AC_test/IncomingPhoneNumbers.json?PageSize=1000&Page=1",
      "https://api.twilio.com/2010-04-01/Accounts/AC_test/IncomingPhoneNumbers.json?PageSize=1000&Page=2",
    ]);
  });

  it("reads an account with no numbers as an empty list", async () => {
    queuePages(twilioPage(0, 0, 0, false));
    await expect(provider().listOwnedPhoneNumbers()).resolves.toEqual({ numbers: [], reportedTotal: null });
  });

  it("throws rather than return part of the list", async () => {
    // A later page fails.
    queuePages(twilioPage(0, 0, 1000, true), new Error("Twilio is unavailable."));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("Twilio is unavailable.");
    // A page before the last comes back short.
    queuePages(twilioPage(0, 0, 999, true), twilioPage(1, 999, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("with more pages after it");
    // A page comes back out of order.
    queuePages(twilioPage(0, 0, 1000, true), twilioPage(2, 1000, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("where page 1 was due");
    // A number shows up on two pages.
    queuePages(twilioPage(0, 0, 1000, true), twilioPage(1, 999, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("twice");
    // A number comes back without its SID.
    const blank = twilioPage(0, 0, 1, false);
    blank.incoming_phone_numbers[0]!.sid = "";
    queuePages(blank);
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("without its SID");
  });
});

describe("TwilioProvider call pricing", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const leg = (fields: Record<string, unknown>) => ({ sid: "CA1", price_unit: "USD", status: "completed", direction: "inbound", ...fields });

  it("adds up the call and each leg that connected", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(leg({ price: "-0.0085" })))
      .mockResolvedValueOnce(jsonResponse({ calls: [leg({ price: "-0.014" }), leg({ price: null, status: "no-answer" })] }));
    expect((await provider().getCallTreePricing({ providerCallId: "CA1" })).providerCostUsd).toBeCloseTo(0.0225);
  });

  it("reports no cost until Twilio prices every connected leg", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(leg({ price: "-0.0085" })))
      .mockResolvedValueOnce(jsonResponse({ calls: [leg({ price: null })] }));
    expect(await provider().getCallTreePricing({ providerCallId: "CA1" })).not.toHaveProperty("providerCostUsd");
  });

  it("finds the inbound call to one of the business's numbers, nearest the start", async () => {
    const near = new Date("2026-10-01T12:00:00Z");
    const call = (sid: string, to: string, direction: string, offsetMs: number) => ({ sid, to, direction, status: "completed", start_time: new Date(near.getTime() + offsetMs).toUTCString() });
    fetchMock.mockResolvedValueOnce(jsonResponse({
      calls: [
        call("CAother", "+15550000000", "inbound", 0),
        call("CAtrunk", "+14165550123", "trunking-originating", 0),
        call("CAfar", "+14165550123", "inbound", -60_000),
        call("CAnear", "+14165550123", "inbound", -15_000),
      ],
    }));
    expect(await provider().findInboundCall({ from: "+14165550134", dialled: ["+14165550123"], near })).toBe("CAnear");
    const req = callRequest(0);
    expect(req.url.searchParams.get("From")).toBe("+14165550134");
    expect(req.url.searchParams.get("StartTime>")).toBe("2026-10-01T11:58:00Z");
    expect(req.url.searchParams.get("StartTime<")).toBe("2026-10-01T12:02:00Z");
  });
});

describe("TwilioProvider call legs", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("lists the calls a parent call started, by ParentCallSid", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      calls: [{
        sid: "CAchild",
        status: "in-progress",
        direction: "trunking-originating",
        trunk_sid: "TK1",
        phone_number_sid: "PN1",
        parent_call_sid: "CAparent",
        start_time: "2026-12-10T12:00:00Z",
        from: "+14165550134",
      }],
    }));
    expect(await provider().listChildCalls({ parentCallId: "CAparent" })).toEqual([{
      sid: "CAchild",
      status: "in-progress",
      direction: "trunking-originating",
      trunkSid: "TK1",
      phoneNumberSid: "PN1",
      parentCallSid: "CAparent",
      startTime: new Date("2026-12-10T12:00:00Z"),
    }]);
    const req = callRequest(0);
    expect(req.url.searchParams.get("ParentCallSid")).toBe("CAparent");
    expect(req.url.searchParams.get("PageSize")).toBe("20");
  });

  it("reads no leg for a call the account doesn't have", async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(404, "HTTP 404"));
    await expect(provider().getCallLeg({ providerCallId: "CA1" })).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(errorResponse(500, "HTTP 500"));
    await expect(provider().getCallLeg({ providerCallId: "CA1" })).rejects.toThrow("HTTP 500");
  });

  it("ends a call by updating its status", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ sid: "CA1", status: "completed" }));
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).resolves.toBe(true);
    const req = callRequest(0);
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/2010-04-01/Accounts/AC_test/Calls/CA1.json");
    expect(req.body).toEqual({ Status: "completed" });
  });

  it("reports a call that ended before the update, and throws when it's still going", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(400, "HTTP 400"))
      .mockResolvedValueOnce(jsonResponse({ sid: "CA1", status: "completed", direction: "trunking-originating" }));
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).resolves.toBe(false);

    fetchMock
      .mockResolvedValueOnce(errorResponse(503, "HTTP 503"))
      .mockResolvedValueOnce(jsonResponse({ sid: "CA1", status: "in-progress", direction: "trunking-originating" }));
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).rejects.toThrow("HTTP 503");
  });
});
