import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const numberResource = { remove: vi.fn(), update: vi.fn(), fetch: vi.fn() };
  const incomingPhoneNumbers = Object.assign(vi.fn(() => numberResource), { create: vi.fn(), list: vi.fn() });
  const localList = vi.fn();
  const tollFreeList = vi.fn();
  const mobileList = vi.fn();
  const verificationCreate = vi.fn();
  const countryPricing = vi.fn();
  const client = {
    pricing: { v1: { phoneNumbers: { countries: vi.fn(() => ({ fetch: countryPricing })) } } },
    incomingPhoneNumbers,
    availablePhoneNumbers: vi.fn(() => ({ local: { list: localList }, mobile: { list: mobileList }, tollFree: { list: tollFreeList } })),
    verify: { v2: { services: vi.fn(() => ({ verifications: { create: verificationCreate } })) } },
    messages: Object.assign(vi.fn(), { create: vi.fn() }),
    calls: vi.fn(),
  };
  return { client, incomingPhoneNumbers, numberResource, localList, mobileList, tollFreeList, verificationCreate, countryPricing };
});

vi.mock("twilio", () => ({ default: vi.fn(() => mocks.client) }));

import { getTwilioProviderErrorCode, TwilioProvider } from "./twilioProvider";
import twilio from "twilio";
import { CarrierNumberMissingError } from "../telephony/types";

describe("TwilioProvider phone provisioning", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("blocks unapproved sends and inventory mutations during certification", async () => {
    vi.stubEnv("LOBBYSTACK_CERTIFICATION_MODE", "true");
    vi.stubEnv("LOBBYSTACK_CERTIFICATION_PHONES", "+14165550123");
    const client = provider();
    await expect(client.sendSms({ to: "+14165550999", from: "+14165550100", body: "fixture" })).rejects.toThrow("CERTIFICATION_RECIPIENT_BLOCKED");
    await expect(client.verifyPhone({ to: "+14165550999", serviceSid: "fixture" })).rejects.toThrow("CERTIFICATION_RECIPIENT_BLOCKED");
    await expect(client.releasePhoneNumber({ providerPhoneId: "fixture" })).rejects.toThrow("CERTIFICATION_OPERATION_BLOCKED");
    await expect(client.addNumberToSipTrunk({ trunkSid: "fixture", providerPhoneId: "fixture" })).rejects.toThrow("CERTIFICATION_OPERATION_BLOCKED");
    expect(mocks.client.messages.create).not.toHaveBeenCalled();
    expect(mocks.verificationCreate).not.toHaveBeenCalled();
    expect(mocks.incomingPhoneNumbers).not.toHaveBeenCalled();
  });

  it("authenticates a restricted REST key with the owning account", () => {
    new TwilioProvider({ accountSid: "ACowner", apiKeySid: "SKrestricted", apiKeySecret: "restricted-secret" });
    expect(twilio).toHaveBeenCalledWith("SKrestricted", "restricted-secret", { accountSid: "ACowner" });
  });

  it("requests numbers that take calls, texting or not, and normalizes Twilio's uppercase capability keys", async () => {
    mocks.localList.mockResolvedValue([{ phoneNumber: "+14165550100", locality: "Toronto", region: "ON", capabilities: { SMS: true, voice: true } }, { phoneNumber: "+14165550101", capabilities: { SMS: false, voice: true } }, { phoneNumber: "+14165550102", capabilities: { SMS: true, voice: false } }]);
    const result = await provider().listAvailablePhoneNumbers({ countryCode: "ca", kind: "local", areaCode: "416", limit: 50 });
    expect(mocks.localList).toHaveBeenCalledWith(expect.objectContaining({ areaCode: 416, voiceEnabled: true, limit: 20 }));
    expect(mocks.localList.mock.calls[0]![0]).not.toHaveProperty("smsEnabled");
    expect(result).toEqual([
      { phoneE164: "+14165550100", locality: "Toronto", region: "ON", countryCode: "CA", capabilities: { sms: true, voice: true } },
      { phoneE164: "+14165550101", countryCode: "CA", capabilities: { sms: false, voice: true } },
    ]);
  });

  it("purchases and can reconcile an already-owned number", async () => {
    mocks.incomingPhoneNumbers.create.mockResolvedValue({ sid: "PN123", phoneNumber: "+14165550100", smsUrl: "https://app.test/sms", voiceUrl: "https://app.test/voice" });
    mocks.incomingPhoneNumbers.list.mockResolvedValue([{ sid: "PN123", phoneNumber: "+14165550100", friendlyName: "LobbyStack" }]);
    const twilio = provider();
    expect(await twilio.purchasePhoneNumber({ e164: "+14165550100", friendlyName: "LobbyStack", smsUrl: "https://app.test/sms", statusCallbackUrl: "https://app.test/status" })).toEqual({ providerPhoneId: "PN123", e164: "+14165550100", smsUrl: "https://app.test/sms" });
    expect(await twilio.findOwnedPhoneNumber({ e164: "+14165550100" })).toEqual({ providerPhoneId: "PN123", e164: "+14165550100", friendlyName: "LobbyStack" });
  });

  it("lists mobile inventory and buys a number under its regulatory bundle and address", async () => {
    mocks.mobileList.mockResolvedValue([{ phoneNumber: "+61491570006", capabilities: { SMS: true, voice: true } }]);
    mocks.incomingPhoneNumbers.create.mockResolvedValue({ sid: "PN456", phoneNumber: "+61491570006" });
    const twilio = provider();
    expect(await twilio.listAvailablePhoneNumbers({ countryCode: "AU", kind: "mobile", limit: 10 })).toEqual([{ phoneE164: "+61491570006", countryCode: "AU", capabilities: { sms: true, voice: true } }]);
    expect(mocks.localList).not.toHaveBeenCalled();
    await twilio.purchasePhoneNumber({ e164: "+61491570006", friendlyName: "LobbyStack", smsUrl: "https://app.test/sms", statusCallbackUrl: "https://app.test/status", bundleSid: "BU123", addressSid: "AD123" });
    expect(mocks.incomingPhoneNumbers.create).toHaveBeenCalledWith(expect.objectContaining({ phoneNumber: "+61491570006", bundleSid: "BU123", addressSid: "AD123" }));
  });

  it("starts Verify and returns the durable verification SID", async () => {
    mocks.verificationCreate.mockResolvedValue({ sid: "VE123", status: "pending" });
    expect(await provider().verifyPhone({ to: "+14165550100", serviceSid: "VA123" })).toEqual({ verificationSid: "VE123", status: "pending" });
    expect(mocks.verificationCreate).toHaveBeenCalledWith({ to: "+14165550100", channel: "sms" });
  });

  it("removes emergency configuration before retrying release", async () => {
    mocks.numberResource.remove.mockRejectedValueOnce(new Error("Remove the emergency address before release.")).mockResolvedValueOnce(undefined);
    mocks.numberResource.fetch.mockResolvedValue({ emergencyStatus: "Inactive", emergencyAddressSid: null, emergencyAddressStatus: "unregistered" });
    await provider().releasePhoneNumber({ providerPhoneId: "PN123" });
    expect(mocks.numberResource.update).toHaveBeenNthCalledWith(1, { emergencyStatus: "Inactive" });
    expect(mocks.numberResource.update).toHaveBeenNthCalledWith(2, { emergencyAddressSid: "" });
    expect(mocks.numberResource.remove).toHaveBeenCalledTimes(2);
  });

  it("reports a number the account no longer has, and only that number, as missing", async () => {
    const notFound = () => Object.assign(new Error("The requested resource was not found"), { status: 404, code: 20404 });
    const trunkNumbers = { create: vi.fn(), remove: vi.fn() };
    Object.assign(mocks.client, { trunking: { v1: { trunks: vi.fn(() => ({ phoneNumbers: Object.assign(vi.fn(() => trunkNumbers), trunkNumbers) })) } } });

    mocks.numberResource.remove.mockRejectedValueOnce(notFound());
    await expect(provider().releasePhoneNumber({ providerPhoneId: "PN404" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", carrier: "twilio", providerPhoneId: "PN404" });
    mocks.numberResource.fetch.mockRejectedValueOnce(notFound());
    await expect(provider().routeNumber({ providerPhoneId: "PN404", trunkSid: "TK1", mode: "fallback", fallbackUrl: "https://example.test/voice" })).rejects.toBeInstanceOf(CarrierNumberMissingError);
    mocks.numberResource.fetch.mockRejectedValueOnce(notFound());
    await expect(provider().addNumberToSipTrunk({ trunkSid: "TK1", providerPhoneId: "PN404" })).rejects.toBeInstanceOf(CarrierNumberMissingError);

    // A missing trunk answers 404 too, and isn't the number.
    mocks.numberResource.fetch.mockResolvedValueOnce({ trunkSid: null });
    trunkNumbers.create.mockRejectedValueOnce(notFound());
    await expect(provider().addNumberToSipTrunk({ trunkSid: "TK404", providerPhoneId: "PN1" })).rejects.not.toBeInstanceOf(CarrierNumberMissingError);
    // Nor is any other error on the number.
    mocks.numberResource.remove.mockRejectedValueOnce(Object.assign(new Error("Server error"), { status: 500 }));
    await expect(provider().releasePhoneNumber({ providerPhoneId: "PN1" })).rejects.toThrow("Server error");
  });

  it("fetches the SIP trunk that confirms the account", async () => {
    const trunkFetch = vi.fn().mockResolvedValue({ sid: "TK1" });
    const trunks = vi.fn(() => ({ fetch: trunkFetch }));
    Object.assign(mocks.client, { trunking: { v1: { trunks } } });
    await provider().fetchSipTrunk({ trunkSid: "TK1" });
    expect(trunks).toHaveBeenCalledWith("TK1");
    trunkFetch.mockRejectedValueOnce(Object.assign(new Error("The requested resource was not found"), { status: 404, code: 20404 }));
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
  beforeEach(() => vi.clearAllMocks());

  it("reads the account's current monthly price for the kind of number, in US cents", async () => {
    mocks.countryPricing.mockResolvedValue({ priceUnit: "USD", phoneNumberPrices: [{ numberType: "local", basePrice: "3.40", currentPrice: "3.25" }, { numberType: "toll free", basePrice: "4.50", currentPrice: "4.50" }] });
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "ca", kind: "local" })).resolves.toEqual({ monthlyCents: 325 });
    expect(mocks.client.pricing.v1.phoneNumbers.countries).toHaveBeenCalledWith("CA");
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "CA", kind: "toll_free" })).resolves.toEqual({ monthlyCents: 450 });
  });

  it("refuses a kind Twilio doesn't price there, or a price in another currency", async () => {
    mocks.countryPricing.mockResolvedValue({ priceUnit: "USD", phoneNumberPrices: [{ numberType: "local", basePrice: "3.40", currentPrice: "3.40" }] });
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "GB", kind: "mobile" })).rejects.toThrow("Twilio has no monthly price for mobile numbers in GB.");
    mocks.countryPricing.mockResolvedValue({ priceUnit: "EUR", phoneNumberPrices: [{ numberType: "mobile", basePrice: "3.40", currentPrice: "3.40" }] });
    await expect(provider().getPhoneNumberMonthlyPrice({ countryCode: "GB", kind: "mobile" })).rejects.toThrow("not US dollars");
  });
});

function provider(): TwilioProvider {
  return new TwilioProvider({ accountSid: "AC_test", authToken: "secret" });
}

describe("TwilioProvider owned numbers", () => {
  beforeEach(() => vi.clearAllMocks());

  /** One page of Twilio's IncomingPhoneNumbers list, `count` numbers long from `first`. */
  const twilioPage = (index: number, first: number, count: number, next: boolean) => ({
    _payload: { page: index, page_size: 1000 },
    instances: Array.from({ length: count }, (_, offset) => ({ sid: `PN${first + offset}`, phoneNumber: `+1416555${String(first + offset).padStart(4, "0")}` })),
    nextPageUrl: next ? `https://api.twilio.com/next/${index + 1}` : undefined,
  });
  const withPages = (...pages: Array<ReturnType<typeof twilioPage> | Error>) => {
    const [first, ...rest] = pages;
    const getPage = vi.fn();
    for (const page of rest) {
      if (page instanceof Error) getPage.mockRejectedValueOnce(page);
      else getPage.mockResolvedValueOnce(page);
    }
    Object.assign(mocks.incomingPhoneNumbers, { page: vi.fn().mockResolvedValue(first), getPage });
    return getPage;
  };

  it("reads every page of the account's numbers", async () => {
    const getPage = withPages(twilioPage(0, 0, 1000, true), twilioPage(1, 1000, 1000, true), twilioPage(2, 2000, 3, false));
    const owned = await provider().listOwnedPhoneNumbers();
    expect(owned.reportedTotal).toBeNull();
    expect(owned.numbers).toHaveLength(2003);
    expect(owned.numbers[2002]).toEqual({ providerPhoneId: "PN2002", e164: "+14165552002" });
    expect((mocks.incomingPhoneNumbers as unknown as { page: ReturnType<typeof vi.fn> }).page).toHaveBeenCalledWith({ pageSize: 1000 });
    expect(getPage.mock.calls.map((call) => call[0])).toEqual(["https://api.twilio.com/next/1", "https://api.twilio.com/next/2"]);
  });

  it("reads an account with no numbers as an empty list", async () => {
    withPages(twilioPage(0, 0, 0, false));
    await expect(provider().listOwnedPhoneNumbers()).resolves.toEqual({ numbers: [], reportedTotal: null });
  });

  it("throws rather than return part of the list", async () => {
    // A later page fails.
    withPages(twilioPage(0, 0, 1000, true), new Error("Twilio is unavailable."));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("Twilio is unavailable.");
    // A page before the last comes back short.
    withPages(twilioPage(0, 0, 999, true), twilioPage(1, 999, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("with more pages after it");
    // A page comes back out of order.
    withPages(twilioPage(0, 0, 1000, true), twilioPage(2, 1000, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("where page 1 was due");
    // A number shows up on two pages.
    withPages(twilioPage(0, 0, 1000, true), twilioPage(1, 999, 1, false));
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("twice");
    // A number comes back without its SID.
    const blank = twilioPage(0, 0, 1, false);
    blank.instances[0]!.sid = "";
    withPages(blank);
    await expect(provider().listOwnedPhoneNumbers()).rejects.toThrow("without its SID");
  });
});

describe("TwilioProvider call pricing", () => {
  beforeEach(() => vi.clearAllMocks());

  const leg = (fields: Record<string, unknown>) => ({ priceUnit: "USD", status: "completed", ...fields });
  const withCalls = (parent: unknown, children: unknown[]) => {
    Object.assign(mocks.client.calls, { list: vi.fn().mockResolvedValue(children) });
    mocks.client.calls.mockReturnValue({ fetch: vi.fn().mockResolvedValue(parent) });
  };

  it("adds up the call and each leg that connected", async () => {
    withCalls(leg({ price: "-0.0085" }), [leg({ price: "-0.014" }), leg({ price: null, status: "no-answer" })]);
    expect((await provider().getCallTreePricing({ providerCallId: "CA1" })).providerCostUsd).toBeCloseTo(0.0225);
  });

  it("reports no cost until Twilio prices every connected leg", async () => {
    withCalls(leg({ price: "-0.0085" }), [leg({ price: null })]);
    expect(await provider().getCallTreePricing({ providerCallId: "CA1" })).not.toHaveProperty("providerCostUsd");
  });

  it("finds the inbound call to one of the business's numbers, nearest the start", async () => {
    const near = new Date("2026-10-01T12:00:00Z");
    const call = (sid: string, to: string, direction: string, offsetMs: number) => ({ sid, to, direction, startTime: new Date(near.getTime() + offsetMs) });
    Object.assign(mocks.client.calls, { list: vi.fn().mockResolvedValue([call("CAother", "+15550000000", "inbound", 0), call("CAtrunk", "+14165550123", "trunking-originating", 0), call("CAfar", "+14165550123", "inbound", -60_000), call("CAnear", "+14165550123", "inbound", -15_000)]) });
    expect(await provider().findInboundCall({ from: "+14165550134", dialled: ["+14165550123"], near })).toBe("CAnear");
  });
});

describe("TwilioProvider call legs", () => {
  beforeEach(() => vi.clearAllMocks());

  const twilioError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
  const withCall = (resource: { fetch?: unknown; update?: unknown }) => mocks.client.calls.mockReturnValue(resource);

  it("lists the calls a parent call started, by ParentCallSid", async () => {
    const list = vi.fn().mockResolvedValue([{ sid: "CAchild", status: "in-progress", direction: "trunking-originating", trunkSid: "TK1", phoneNumberSid: "PN1", parentCallSid: "CAparent", startTime: new Date("2026-12-10T12:00:00Z"), from: "+14165550134" }]);
    Object.assign(mocks.client.calls, { list });
    expect(await provider().listChildCalls({ parentCallId: "CAparent" })).toEqual([{ sid: "CAchild", status: "in-progress", direction: "trunking-originating", trunkSid: "TK1", phoneNumberSid: "PN1", parentCallSid: "CAparent", startTime: new Date("2026-12-10T12:00:00Z") }]);
    expect(list).toHaveBeenCalledWith({ parentCallSid: "CAparent", limit: 20 });
  });

  it("reads no leg for a call the account doesn't have", async () => {
    withCall({ fetch: vi.fn().mockRejectedValue(twilioError(404)) });
    await expect(provider().getCallLeg({ providerCallId: "CA1" })).resolves.toBeUndefined();
    withCall({ fetch: vi.fn().mockRejectedValue(twilioError(500)) });
    await expect(provider().getCallLeg({ providerCallId: "CA1" })).rejects.toThrow("HTTP 500");
  });

  it("ends a call by updating its status", async () => {
    const update = vi.fn().mockResolvedValue({});
    withCall({ update });
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).resolves.toBe(true);
    expect(mocks.client.calls).toHaveBeenCalledWith("CA1");
    expect(update).toHaveBeenCalledWith({ status: "completed" });
  });

  it("reports a call that ended before the update, and throws when it's still going", async () => {
    withCall({ update: vi.fn().mockRejectedValue(twilioError(400)), fetch: vi.fn().mockResolvedValue({ sid: "CA1", status: "completed", direction: "trunking-originating" }) });
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).resolves.toBe(false);
    withCall({ update: vi.fn().mockRejectedValue(twilioError(503)), fetch: vi.fn().mockResolvedValue({ sid: "CA1", status: "in-progress", direction: "trunking-originating" }) });
    await expect(provider().endCall({ providerCallId: "CA1", status: "completed" })).rejects.toThrow("HTTP 503");
  });
});
