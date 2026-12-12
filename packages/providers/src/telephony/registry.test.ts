import { describe, expect, it, vi } from "vitest";

import { createTelephony, guardedNumberSearch } from "./registry";
import type { CarrierAdapters, CarrierId, NumberInventory } from "./types";

function inventory(carrier: CarrierId): NumberInventory {
  return {
    carrier,
    listAvailablePhoneNumbers: vi.fn(async (input) => [{ phoneE164: carrier === "twilio" ? "+14165550100" : "+12125550100", countryCode: input.countryCode, capabilities: { sms: true, voice: true } }]),
    getPhoneNumberMonthlyPrice: vi.fn(),
    findOwnedPhoneNumber: vi.fn(),
    listOwnedPhoneNumbers: vi.fn(),
    confirmAccount: vi.fn(),
    purchasePhoneNumber: vi.fn(),
    releasePhoneNumber: vi.fn(),
    isNumberUnavailableError: () => false,
  };
}

function carrier(id: CarrierId): CarrierAdapters {
  return { carrier: id, inventory: inventory(id), verifier: { carrier: id, sendCode: vi.fn(), checkCode: vi.fn() }, lineTypes: { carrier: id, lookupLineType: vi.fn() } };
}

describe("createTelephony", () => {
  it("searches each country at the carrier its route names, and tags the numbers with it", async () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    const telephony = createTelephony({ TELEPHONY_NUMBERS: "US:telnyx,*:twilio" }, { twilio: () => twilio, telnyx: () => telnyx });
    expect(await telephony.numbers.listAvailablePhoneNumbers({ countryCode: "US", kind: "local", limit: 1 })).toEqual([expect.objectContaining({ phoneE164: "+12125550100", carrier: "telnyx" })]);
    expect(await telephony.numbers.listAvailablePhoneNumbers({ countryCode: "CA", kind: "local", limit: 1 })).toEqual([expect.objectContaining({ phoneE164: "+14165550100", carrier: "twilio" })]);
    expect(telnyx.inventory!.listAvailablePhoneNumbers).toHaveBeenCalledOnce();
  });

  it("answers phone_numbers_unavailable for a country whose carrier has no credentials", async () => {
    const telephony = createTelephony({ TELEPHONY_NUMBERS: "US:telnyx" }, { twilio: () => carrier("twilio"), telnyx: () => undefined });
    await expect(telephony.numbers.listAvailablePhoneNumbers({ countryCode: "US", kind: "local", limit: 1 })).rejects.toMatchObject({ status: 503, code: "phone_numbers_unavailable" });
  });

  it("sends operations on a number to its own carrier, and older rows to Twilio", () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    const telephony = createTelephony({}, { twilio: () => twilio, telnyx: () => telnyx });
    expect(telephony.forNumber("telnyx")).toBe(telnyx);
    expect(telephony.forNumber(null)).toBe(twilio);
    // A carrier a newer build wrote isn't sent to Twilio.
    expect(telephony.forNumber("vonage")).toBeUndefined();
  });

  it("runs the search limit once, and only when the country's carrier can search", async () => {
    const telephony = createTelephony({ TELEPHONY_NUMBERS: "US:telnyx,*:twilio" }, { twilio: () => carrier("twilio"), telnyx: () => undefined });
    const limit = vi.fn(async () => undefined);
    const guarded = guardedNumberSearch(telephony.numbers, limit);
    await expect(guarded.listAvailablePhoneNumbers({ countryCode: "US", kind: "local", limit: 1 })).rejects.toMatchObject({ code: "phone_numbers_unavailable" });
    expect(limit).not.toHaveBeenCalled();
    await guarded.listAvailablePhoneNumbers({ countryCode: "CA", kind: "local", limit: 1 });
    await guarded.listAvailablePhoneNumbers({ countryCode: "CA", kind: "mobile", limit: 1 });
    expect(limit).toHaveBeenCalledOnce();
  });

  it("takes Verify and Lookup from the carriers their settings name", () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    const telephony = createTelephony({ TELEPHONY_VERIFY: "telnyx" }, { twilio: () => twilio, telnyx: () => telnyx });
    expect(telephony.verifier).toBe(telnyx.verifier);
    expect(telephony.lineTypes?.carrier).toBe("twilio");
    expect(createTelephony({}, { twilio: () => twilio, telnyx: () => undefined }).lineTypes).toBe(twilio.lineTypes);
  });

  it("asks Twilio Lookup when Telnyx can't tell a mobile from a fixed line, and keeps Telnyx's answer otherwise", async () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    // Telnyx reads "fixed line or mobile" as unknown; Twilio's line type intelligence says which.
    const answers: Record<string, string | null> = { "+14165550101": "unknown", "+14165550102": null, "+14165550103": "mobile", "+14165550104": "nonFixedVoip" };
    vi.mocked(telnyx.lineTypes!.lookupLineType).mockImplementation(async (phone) => answers[phone] ?? null);
    vi.mocked(twilio.lineTypes!.lookupLineType).mockImplementation(async (phone) => phone === "+14165550102" ? "landline" : "mobile");
    const telephony = createTelephony({ TELEPHONY_LOOKUP: "telnyx" }, { twilio: () => twilio, telnyx: () => telnyx });
    expect(telephony.lineTypes?.carrier).toBe("telnyx");
    expect(await telephony.lineTypes!.lookupLineType("+14165550101")).toBe("mobile");
    expect(await telephony.lineTypes!.lookupLineType("+14165550102")).toBe("landline");
    expect(await telephony.lineTypes!.lookupLineType("+14165550103")).toBe("mobile");
    expect(await telephony.lineTypes!.lookupLineType("+14165550104")).toBe("nonFixedVoip");
    // Twilio answered only for the lines Telnyx couldn't place.
    expect(vi.mocked(twilio.lineTypes!.lookupLineType).mock.calls.map(([phone]) => phone)).toEqual(["+14165550101", "+14165550102"]);
  });

  it("keeps Telnyx's unknown when Twilio isn't configured, or its lookup fails, so the trial refuses the line", async () => {
    const telnyx = carrier("telnyx");
    vi.mocked(telnyx.lineTypes!.lookupLineType).mockResolvedValue("unknown");
    expect(await createTelephony({ TELEPHONY_LOOKUP: "telnyx" }, { twilio: () => undefined, telnyx: () => telnyx }).lineTypes!.lookupLineType("+14165550101")).toBe("unknown");
    const twilio = carrier("twilio");
    vi.mocked(twilio.lineTypes!.lookupLineType).mockRejectedValue(new Error("Twilio is down"));
    expect(await createTelephony({ TELEPHONY_LOOKUP: "telnyx" }, { twilio: () => twilio, telnyx: () => telnyx }).lineTypes!.lookupLineType("+14165550101")).toBe("unknown");
  });

  it("asks Twilio when Telnyx calls a +1 number a fixed line, and takes Twilio's answer", async () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    // Telnyx reads the type of the number's block, which a mobile ported from a fixed line keeps.
    vi.mocked(telnyx.lineTypes!.lookupLineType).mockResolvedValue("landline");
    vi.mocked(twilio.lineTypes!.lookupLineType).mockImplementation(async (phone) => ({ "+15145550101": "mobile", "+15145550102": "landline", "+15145550103": "nonFixedVoip" })[phone] ?? null);
    const lookup = createTelephony({ TELEPHONY_LOOKUP: "telnyx" }, { twilio: () => twilio, telnyx: () => telnyx }).lineTypes!;
    expect(await lookup.lookupLineType("+15145550101")).toBe("mobile");
    expect(await lookup.lookupLineType("+15145550102")).toBe("landline");
    expect(await lookup.lookupLineType("+15145550103")).toBe("nonFixedVoip");
    // Twilio has no answer, so Telnyx's stands.
    expect(await lookup.lookupLineType("+15145550104")).toBe("landline");
    // Outside +1, Telnyx's fixed line stands without a second lookup.
    expect(await lookup.lookupLineType("+442071230000")).toBe("landline");
    expect(vi.mocked(twilio.lineTypes!.lookupLineType).mock.calls.map(([phone]) => phone)).toEqual(["+15145550101", "+15145550102", "+15145550103", "+15145550104"]);
  });

  it("asks Twilio when Telnyx refuses the lookup, as it does Canadian numbers on an account without them, and keeps the error when Twilio can't answer", async () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    const refused = new Error("Telnyx /number_lookup answered 422");
    vi.mocked(telnyx.lineTypes!.lookupLineType).mockRejectedValue(refused);
    vi.mocked(twilio.lineTypes!.lookupLineType).mockImplementation(async (phone) => phone === "+15145550101" ? "mobile" : null);
    const lookup = createTelephony({ TELEPHONY_LOOKUP: "telnyx" }, { twilio: () => twilio, telnyx: () => telnyx }).lineTypes!;
    expect(await lookup.lookupLineType("+15145550101")).toBe("mobile");
    await expect(lookup.lookupLineType("+15145550102")).rejects.toBe(refused);
    vi.mocked(twilio.lineTypes!.lookupLineType).mockRejectedValue(new Error("Twilio is down"));
    await expect(lookup.lookupLineType("+15145550101")).rejects.toBe(refused);
  });

  it("asks Telnyx when Twilio has no line type, and keeps every answer Twilio gives", async () => {
    const twilio = carrier("twilio"); const telnyx = carrier("telnyx");
    vi.mocked(twilio.lineTypes!.lookupLineType).mockImplementation(async (phone) => ({ "+15145550102": "landline", "+15145550103": "mobile" })[phone] ?? null);
    vi.mocked(telnyx.lineTypes!.lookupLineType).mockResolvedValue("mobile");
    const lookup = createTelephony({}, { twilio: () => twilio, telnyx: () => telnyx }).lineTypes!;
    expect(await lookup.lookupLineType("+15145550101")).toBe("mobile");
    expect(await lookup.lookupLineType("+15145550102")).toBe("landline");
    expect(await lookup.lookupLineType("+15145550103")).toBe("mobile");
    expect(vi.mocked(telnyx.lineTypes!.lookupLineType).mock.calls.map(([phone]) => phone)).toEqual(["+15145550101"]);
  });

  it("builds nothing for a carrier without credentials", () => {
    const telephony = createTelephony({});
    expect(telephony.carriers).toEqual({});
    expect(telephony.alertSms).toBeUndefined();
  });

  it("fails on malformed routing instead of guessing", () => {
    expect(() => createTelephony({ TELEPHONY_NUMBERS: "US=telnyx" })).toThrow("malformed entry");
  });
});

describe("ordering by city", () => {
  const ROUTES = { TELEPHONY_NUMBERS: "RS:zadarma", ZADARMA_DOCUMENTS_GROUP_ID: "5" };
  const assigning = () => {
    const zadarma = carrier("zadarma");
    zadarma.inventory!.listOrderCities = vi.fn(async () => ["Belgrade", "Novi Sad"]);
    zadarma.inventory!.orderAssignedPhoneNumber = vi.fn(async () => ({ providerPhoneId: "381210000001", e164: "+381210000001" }));
    return zadarma;
  };

  it("goes to the carrier the country's route names when it assigns the number at order, and tags the number with it", async () => {
    const zadarma = assigning();
    const { assignedNumbers } = createTelephony(ROUTES, { twilio: () => carrier("twilio"), zadarma: () => zadarma });
    expect(assignedNumbers.assignsOnOrder("RS")).toBe(true);
    expect(await assignedNumbers.listCities({ countryCode: "RS", kind: "local" })).toEqual(["Belgrade", "Novi Sad"]);
    expect(await assignedNumbers.order({ countryCode: "RS", kind: "local", city: "Novi Sad", label: "x" })).toEqual({ carrier: "zadarma", providerPhoneId: "381210000001", e164: "+381210000001" });
    expect(zadarma.inventory!.orderAssignedPhoneNumber).toHaveBeenCalledWith({ countryCode: "RS", kind: "local", city: "Novi Sad", label: "x" });
  });

  it("lists the numbers the carrier holds in a city, tagged with it, and readies one to give out", async () => {
    const zadarma = assigning();
    zadarma.inventory!.listReusablePhoneNumbers = vi.fn(async () => [{ providerPhoneId: "381210000002", e164: "+381210000002" }]);
    zadarma.inventory!.takeReusablePhoneNumber = vi.fn(async () => undefined);
    const { assignedNumbers } = createTelephony(ROUTES, { twilio: () => carrier("twilio"), zadarma: () => zadarma });
    expect(await assignedNumbers.listReusable({ countryCode: "RS", kind: "local", city: "Novi Sad" })).toEqual([{ carrier: "zadarma", providerPhoneId: "381210000002", e164: "+381210000002" }]);
    await assignedNumbers.takeReusable({ carrier: "zadarma", providerPhoneId: "381210000002" });
    expect(zadarma.inventory!.takeReusablePhoneNumber).toHaveBeenCalledWith({ providerPhoneId: "381210000002" });
  });

  it("leaves Serbia to Twilio, which sells none there, until the operator routes it to Zadarma", async () => {
    const zadarma = assigning();
    const telephony = createTelephony({ ZADARMA_DOCUMENTS_GROUP_ID: "5" }, { twilio: () => carrier("twilio"), zadarma: () => zadarma });
    expect(telephony.numbersCarrier("RS")).toBe("twilio");
    expect(telephony.assignedNumbers.assignsOnOrder("RS")).toBe(false);
    expect(telephony.numbers.canSearch("RS")).toBe(false);
    expect(await telephony.assignedNumbers.listCities({ countryCode: "RS", kind: "local" })).toEqual([]);
    await expect(telephony.assignedNumbers.order({ countryCode: "RS", kind: "local", city: "Novi Sad", label: "x" })).rejects.toMatchObject({ code: "phone_numbers_unavailable" });
    expect(zadarma.inventory!.orderAssignedPhoneNumber).not.toHaveBeenCalled();
  });

  it("offers no cities where numbers are picked from a list, or where the carrier's papers aren't in place", async () => {
    const withPapers = createTelephony({ ...ROUTES }, { twilio: () => carrier("twilio"), zadarma: () => assigning() }).assignedNumbers;
    expect(withPapers.assignsOnOrder("US")).toBe(false);
    expect(await withPapers.listCities({ countryCode: "US", kind: "local" })).toEqual([]);
    const without = createTelephony({ TELEPHONY_NUMBERS: "RS:zadarma" }, { twilio: () => carrier("twilio"), zadarma: () => assigning() }).assignedNumbers;
    expect(without.assignsOnOrder("RS")).toBe(false);
    await expect(without.order({ countryCode: "RS", kind: "local", city: "Novi Sad", label: "x" })).rejects.toMatchObject({ code: "phone_numbers_unavailable" });
  });

  it("doesn't let *:zadarma move any country but Serbia to Zadarma", () => {
    const telephony = createTelephony({ TELEPHONY_NUMBERS: "*:zadarma", ZADARMA_DOCUMENTS_GROUP_ID: "5" }, { zadarma: () => assigning() });
    expect(telephony.numbers.canSearch("US")).toBe(false);
    expect(telephony.assignedNumbers.assignsOnOrder("GB")).toBe(false);
    expect(telephony.assignedNumbers.assignsOnOrder("RS")).toBe(true);
  });
});
