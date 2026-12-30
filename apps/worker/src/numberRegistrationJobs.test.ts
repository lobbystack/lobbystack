import { beforeEach, describe, expect, it, vi } from "vitest";

const domain = vi.hoisted(() => ({
  applyNumberRegistrationState: vi.fn(),
  approvedNumberRegistration: vi.fn(),
  dueNumberRegistrations: vi.fn(),
  enqueueNumberRegistrationSync: vi.fn(),
  failStaleNumberRegistrationSubmissions: vi.fn(),
  numberRegistrationToSync: vi.fn(),
  reserveRegisteredNumberClaim: vi.fn(),
}));
vi.mock("@lobbystack/domain", () => domain);

import { RegistrationDiscardError, RegistrationMissingError } from "@lobbystack/providers/telephony/numberRegistration";

import { discardNumberRegistration, purchaseRegisteredNumber, REGISTERED_NUMBER_RETRY_MS, REGISTRATION_DISCARD_MAX_WAIT_MS, REGISTRATION_DISCARD_RETRY_MS, sweepNumberRegistrations, syncNumberRegistration } from "./numberRegistrationJobs";

const context = {} as never;
const input = { businessId: "b0000000-0000-4000-8000-000000000001", registrationId: "r0000000-0000-4000-8000-000000000001" };

function carriers(adapters: { registrar?: unknown; inventory?: unknown }) {
  return { forNumber: vi.fn(() => adapters) } as never;
}

beforeEach(() => { for (const mock of Object.values(domain)) mock.mockReset(); });

describe("syncNumberRegistration", () => {
  it("reads the carrier's status and applies it", async () => {
    domain.numberRegistrationToSync.mockResolvedValue({ carrier: "twilio", registrationId: "BU1" });
    domain.applyNumberRegistrationState.mockResolvedValue("approved");
    const status = vi.fn().mockResolvedValue({ status: "approved", flagged: [] });
    expect(await syncNumberRegistration(context, carriers({ registrar: { status } }), input)).toEqual({ status: "completed", entityId: input.registrationId });
    expect(status).toHaveBeenCalledWith({ registrationId: "BU1" });
    expect(domain.applyNumberRegistrationState).toHaveBeenCalledWith(context, { ...input, state: { status: "approved", flagged: [] } });
  });

  it("fails a registration the carrier no longer has, instead of failing every read", async () => {
    domain.numberRegistrationToSync.mockResolvedValue({ carrier: "twilio", registrationId: "BU1" });
    domain.applyNumberRegistrationState.mockResolvedValue("failed");
    const status = vi.fn().mockRejectedValue(new RegistrationMissingError("BU1"));
    expect(await syncNumberRegistration(context, carriers({ registrar: { status } }), input)).toEqual({ status: "completed", entityId: input.registrationId });
    expect(domain.applyNumberRegistrationState).toHaveBeenCalledWith(context, { ...input, state: { status: "missing" } });
  });

  it("lets any other carrier error fail the read, so it runs again", async () => {
    domain.numberRegistrationToSync.mockResolvedValue({ carrier: "twilio", registrationId: "BU1" });
    const status = vi.fn().mockRejectedValue(new Error("Twilio answered 503."));
    await expect(syncNumberRegistration(context, carriers({ registrar: { status } }), input)).rejects.toThrow("503");
    expect(domain.applyNumberRegistrationState).not.toHaveBeenCalled();
  });

  it("skips a registration no longer in review without calling the carrier", async () => {
    domain.numberRegistrationToSync.mockResolvedValue(null);
    const status = vi.fn();
    expect((await syncNumberRegistration(context, carriers({ registrar: { status } }), input)).status).toBe("skipped");
    expect(status).not.toHaveBeenCalled();
  });
});

describe("sweepNumberRegistrations", () => {
  it("queues a read of each registration due", async () => {
    domain.failStaleNumberRegistrationSubmissions.mockResolvedValue(0);
    domain.dueNumberRegistrations.mockResolvedValue(["r1", "r2"]);
    expect((await sweepNumberRegistrations(context, { businessId: input.businessId })).status).toBe("completed");
    expect(domain.enqueueNumberRegistrationSync).toHaveBeenCalledTimes(2);
  });

  it("fails a submission cut off before review, with nothing to read", async () => {
    domain.failStaleNumberRegistrationSubmissions.mockResolvedValue(1);
    domain.dueNumberRegistrations.mockResolvedValue([]);
    expect((await sweepNumberRegistrations(context, { businessId: input.businessId })).status).toBe("completed");
    expect(domain.failStaleNumberRegistrationSubmissions).toHaveBeenCalledWith(context, { businessId: input.businessId });
    expect(domain.enqueueNumberRegistrationSync).not.toHaveBeenCalled();
  });

  it("skips a business with nothing due and nothing stale", async () => {
    domain.failStaleNumberRegistrationSubmissions.mockResolvedValue(0);
    domain.dueNumberRegistrations.mockResolvedValue([]);
    expect((await sweepNumberRegistrations(context, { businessId: input.businessId })).status).toBe("skipped");
  });
});

describe("discardNumberRegistration", () => {
  const registration = { registrationId: "BU1", documentIds: [] };
  const now = new Date("2026-12-11T12:00:00Z");

  it("deletes the registration", async () => {
    const discard = vi.fn().mockResolvedValue(undefined);
    expect(await discardNumberRegistration({ discard }, registration, { queuedAtMs: now.getTime(), now })).toEqual({ status: "completed", entityId: "BU1" });
  });

  it("tries again later while the carrier keeps an object, such as a bundle its number still uses", async () => {
    const discard = vi.fn().mockRejectedValue(new RegistrationDiscardError(1));
    expect(await discardNumberRegistration({ discard }, registration, { queuedAtMs: now.getTime() - 60_000, now })).toEqual({ status: "deferred", entityId: "BU1", retryAt: new Date(now.getTime() + REGISTRATION_DISCARD_RETRY_MS) });
  });

  it("fails once it has tried for a day, so the failure is reported", async () => {
    const discard = vi.fn().mockRejectedValue(new RegistrationDiscardError(1));
    await expect(discardNumberRegistration({ discard }, registration, { queuedAtMs: now.getTime() - REGISTRATION_DISCARD_MAX_WAIT_MS, now })).rejects.toMatchObject({ name: "RegistrationDiscardError" });
  });

  it("fails at once on any other error", async () => {
    const discard = vi.fn().mockRejectedValue(new Error("twilio number registration is not configured."));
    await expect(discardNumberRegistration({ discard }, registration, { queuedAtMs: now.getTime(), now })).rejects.toThrow("not configured");
  });
});

describe("purchaseRegisteredNumber", () => {
  const registration = { id: input.registrationId, carrier: "twilio", countryCode: "FR", kind: "local", selection: { areaCode: "1", preferredE164: "+33100000002" }, createdBy: "u1", monthlyPriceCents: 135 };
  const number = (phoneE164: string) => ({ phoneE164, countryCode: "FR", capabilities: { sms: false, voice: true } });

  it("claims the preferred number when the carrier still has it", async () => {
    domain.approvedNumberRegistration.mockResolvedValue(registration);
    domain.reserveRegisteredNumberClaim.mockResolvedValue("claim-1");
    const listAvailablePhoneNumbers = vi.fn().mockResolvedValue([number("+33100000001"), number("+33100000002")]);
    expect(await purchaseRegisteredNumber(context, carriers({ inventory: { listAvailablePhoneNumbers } }), input)).toEqual({ status: "completed", entityId: "claim-1" });
    expect(listAvailablePhoneNumbers).toHaveBeenCalledWith({ countryCode: "FR", kind: "local", areaCode: "1", limit: 20 });
    expect(domain.reserveRegisteredNumberClaim).toHaveBeenCalledWith(context, { businessId: input.businessId, registration, e164: "+33100000002" });
  });

  it("searches the whole country when the area has nothing, and tries again later when the country has nothing either", async () => {
    domain.approvedNumberRegistration.mockResolvedValue(registration);
    const listAvailablePhoneNumbers = vi.fn().mockResolvedValue([]);
    const now = new Date("2026-12-04T12:00:00Z");
    expect(await purchaseRegisteredNumber(context, carriers({ inventory: { listAvailablePhoneNumbers } }), { ...input, now })).toEqual({ status: "deferred", entityId: input.registrationId, retryAt: new Date(now.getTime() + REGISTERED_NUMBER_RETRY_MS) });
    expect(listAvailablePhoneNumbers).toHaveBeenLastCalledWith({ countryCode: "FR", kind: "local", limit: 20 });
    expect(domain.reserveRegisteredNumberClaim).not.toHaveBeenCalled();
  });

  it("waits and tries again later when the business no longer qualifies, such as a trial used since or a partner tier lapse", async () => {
    domain.approvedNumberRegistration.mockResolvedValue(registration);
    const listAvailablePhoneNumbers = vi.fn().mockResolvedValue([number("+33100000001")]);
    const now = new Date("2026-12-04T12:00:00Z");
    for (const code of ["trial_already_used", "partner_number_limit_reached", "partner_numbers_unavailable", "daily_claim_quota_reached"]) {
      domain.reserveRegisteredNumberClaim.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      expect(await purchaseRegisteredNumber(context, carriers({ inventory: { listAvailablePhoneNumbers } }), { ...input, now })).toEqual({ status: "deferred", entityId: input.registrationId, retryAt: new Date(now.getTime() + REGISTERED_NUMBER_RETRY_MS) });
    }
  });
});
