import { beforeEach, describe, expect, it, vi } from "vitest";

const domain = vi.hoisted(() => ({
  applyNumberRegistrationState: vi.fn(),
  approvedNumberRegistration: vi.fn(),
  dueNumberRegistrations: vi.fn(),
  enqueueNumberRegistrationSync: vi.fn(),
  numberRegistrationCountries: vi.fn(),
  numberRegistrationToSync: vi.fn(),
  reserveRegisteredNumberClaim: vi.fn(),
}));
vi.mock("@lobbystack/domain", () => domain);

import { purchaseRegisteredNumber, REGISTERED_NUMBER_RETRY_MS, sweepNumberRegistrations, syncNumberRegistration } from "./numberRegistrationJobs";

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

  it("skips a registration no longer in review without calling the carrier", async () => {
    domain.numberRegistrationToSync.mockResolvedValue(null);
    const status = vi.fn();
    expect((await syncNumberRegistration(context, carriers({ registrar: { status } }), input)).status).toBe("skipped");
    expect(status).not.toHaveBeenCalled();
  });
});

describe("sweepNumberRegistrations", () => {
  it("queues a read of each registration due", async () => {
    domain.numberRegistrationCountries.mockReturnValue(["FR"]);
    domain.dueNumberRegistrations.mockResolvedValue(["r1", "r2"]);
    expect((await sweepNumberRegistrations(context, { businessId: input.businessId })).status).toBe("completed");
    expect(domain.enqueueNumberRegistrationSync).toHaveBeenCalledTimes(2);
  });

  it("does nothing on a deployment with no registration country open", async () => {
    domain.numberRegistrationCountries.mockReturnValue([]);
    domain.dueNumberRegistrations.mockResolvedValue(["r1"]);
    const env = { NUMBER_REGISTRATION_COUNTRIES: "" };
    expect(await sweepNumberRegistrations(context, { businessId: input.businessId, env })).toEqual({ status: "skipped", entityId: input.businessId });
    expect(domain.numberRegistrationCountries).toHaveBeenCalledWith(env);
    expect(domain.dueNumberRegistrations).not.toHaveBeenCalled();
    expect(domain.enqueueNumberRegistrationSync).not.toHaveBeenCalled();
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

  it("waits and tries again later when the business no longer qualifies, such as a trial used since", async () => {
    domain.approvedNumberRegistration.mockResolvedValue(registration);
    domain.reserveRegisteredNumberClaim.mockRejectedValue(Object.assign(new Error("used"), { code: "trial_already_used" }));
    const listAvailablePhoneNumbers = vi.fn().mockResolvedValue([number("+33100000001")]);
    const now = new Date("2026-12-04T12:00:00Z");
    expect(await purchaseRegisteredNumber(context, carriers({ inventory: { listAvailablePhoneNumbers } }), { ...input, now })).toEqual({ status: "deferred", entityId: input.registrationId, retryAt: new Date(now.getTime() + REGISTERED_NUMBER_RETRY_MS) });
  });
});
