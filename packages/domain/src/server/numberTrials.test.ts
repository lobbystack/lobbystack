import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loadEntitlement: vi.fn(), requireBusinessMembership: vi.fn() }));

vi.mock("../authz", () => ({ hasMinimumRole: vi.fn(), requireBusinessAdmin: vi.fn(), requireBusinessMembership: mocks.requireBusinessMembership }));
vi.mock("./entitlement", () => ({ loadEntitlement: mocks.loadEntitlement }));
vi.mock("./numberCountrySighting", async () => (await import("./numberCountrySighting.fake")).fakeNumberCountrySighting);

import { numberTrials, onboardingPhoneVerifications, phoneNumbers } from "@lobbystack/db";
import { assertTransferNumberAllowed, transferNumberRefusalInTransaction, trialClaimMarkKeysInTransaction, numberCountries, numberTrialEmailDueAt, numberTrialEndsAt, numberTrialReleaseAt, onboardingNumberTrialOutlookInTransaction, trialCountries } from "./numberTrials";

describe("number trial clock", () => {
  it("ends at midnight after the 14th day in the business's time zone, counting the purchase day as day 1", () => {
    // Bought at 3 p.m. in Montreal on Oct 11: the trial runs through Oct 24.
    const endsAt = numberTrialEndsAt(new Date("2026-10-11T19:00:00Z"), "America/Toronto");
    expect(endsAt.toISOString()).toBe("2026-10-25T04:00:00.000Z");
  });

  it("keeps the number until the day before Twilio bills its second month", () => {
    expect(numberTrialReleaseAt(new Date("2026-10-11T19:00:00Z")).toISOString()).toBe("2026-11-10T19:00:00.000Z");
  });

  it("sends the reminders at 9 a.m. local on day 10, day 13 and the day after the trial", () => {
    const endsAt = new Date("2026-10-25T04:00:00Z");
    expect(numberTrialEmailDueAt("day10", endsAt, "America/Toronto").toISOString()).toBe("2026-10-20T13:00:00.000Z");
    expect(numberTrialEmailDueAt("day13", endsAt, "America/Toronto").toISOString()).toBe("2026-10-23T13:00:00.000Z");
    expect(numberTrialEmailDueAt("ended", endsAt, "America/Toronto").toISOString()).toBe("2026-10-25T13:00:00.000Z");
  });
});

describe("number countries", () => {
  it("sells US, Canadian and Puerto Rican numbers with no registration, and the others once their bundle is set", () => {
    expect(numberCountries({})).toEqual(["US", "CA", "PR"]);
    expect(numberCountries({ TWILIO_GB_BUNDLE_SID: "BU1", TWILIO_AU_BUNDLE_SID: "BU2", TWILIO_NZ_BUNDLE_SID: "BU3", TWILIO_NZ_ADDRESS_SID: "AD3" })).toEqual(["US", "CA", "PR", "GB", "NZ"]);
    expect(numberCountries({ TWILIO_AU_BUNDLE_SID: "BU2", TWILIO_AU_ADDRESS_SID: "AD2" })).toEqual(["US", "CA", "PR", "AU"]);
  });

  it("gives no free trial by default, and no free trial in Australia when trials are enabled", () => {
    expect(trialCountries({ TWILIO_GB_BUNDLE_SID: "BU1", TWILIO_AU_BUNDLE_SID: "BU2", TWILIO_AU_ADDRESS_SID: "AD2" })).toEqual([]);
    expect(trialCountries({ HOST_FREE_NUMBER_TRIALS_ENABLED: "true", TWILIO_GB_BUNDLE_SID: "BU1", TWILIO_AU_BUNDLE_SID: "BU2", TWILIO_AU_ADDRESS_SID: "AD2" })).toEqual(["US", "CA", "PR", "GB"]);
  });
});

describe("assertTransferNumberAllowed", () => {
  // A business with no number trial.
  const tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } as never;
  const businessId = "biz_1";

  it("refuses a number in a country Twilio can't call, including a Caribbean +1 number", async () => {
    await expect(assertTransferNumberAllowed(tx, { businessId, phone: "+18765550100" })).rejects.toMatchObject({ status: 400, code: "transfer_country_unsupported" });
    await expect(assertTransferNumberAllowed(tx, { businessId, phone: "+79161234567" })).rejects.toMatchObject({ status: 400, code: "transfer_country_unsupported" });
  });

  it("accepts a Canadian number", async () => {
    await expect(assertTransferNumberAllowed(tx, { businessId, phone: "+14165550199" })).resolves.toBeUndefined();
  });

  it("refuses premium-rate, shared-cost and personal numbers", async () => {
    for (const phone of ["+449098790000", "+448712345678", "+447000123456", "+19005550100"]) {
      await expect(assertTransferNumberAllowed(tx, { businessId, phone })).rejects.toMatchObject({ status: 400, code: "transfer_number_type_unsupported" });
    }
  });

  it("refuses one of the business's own LobbyStack numbers", async () => {
    const ownLineTx = {
      select: () => ({ from: (table: unknown) => ({ where: () => ({ limit: async () => table === phoneNumbers ? [{ id: "num_1" }] : [] }) }) }),
    } as never;
    await expect(assertTransferNumberAllowed(ownLineTx, { businessId, phone: "+14165550199" })).rejects.toMatchObject({ status: 400, code: "transfer_number_own_line" });
  });
});

describe("transferNumberRefusalInTransaction during a free number trial", () => {
  const businessId = "biz_1";
  function trialTx(rows: { own?: unknown[]; trial?: unknown[]; verified?: unknown[] }) {
    return {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => table === phoneNumbers ? (rows.own ?? []) : table === numberTrials ? (rows.trial ?? []) : table === onboardingPhoneVerifications ? (rows.verified ?? []) : [],
          }),
        }),
      }),
    } as never;
  }

  it("refuses one of the business's own LobbyStack numbers before it reads the trial", async () => {
    await expect(transferNumberRefusalInTransaction(trialTx({ own: [{ id: "num_1" }], trial: [{ verifiedPhone: "+14165550199" }] }), { businessId, phone: "+14165550199" })).resolves.toBe("transfer_number_own_line");
  });

  it("allows only the claimer's verified mobile when the trial has one", async () => {
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: "+447400900111" }] }), { businessId, phone: "+447400900111" })).resolves.toBeNull();
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: "+447400900111" }] }), { businessId, phone: "+14165550199" })).resolves.toBe("trial_transfer_locked");
  });

  it("without a verified mobile, allows US and Canadian numbers and refuses others", async () => {
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: null }] }), { businessId, phone: "+14165550199" })).resolves.toBeNull();
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: null }], verified: [] }), { businessId, phone: "+442079460000" })).resolves.toBe("trial_transfer_us_canada_only");
  });

  it("without a verified mobile, allows a mobile someone verified in this business", async () => {
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: null }], verified: [{ id: "ver_1" }] }), { businessId, phone: "+447400123456" })).resolves.toBeNull();
  });

  it("refuses a premium-rate number before it reads the trial", async () => {
    await expect(transferNumberRefusalInTransaction(trialTx({ trial: [{ verifiedPhone: "+19005550100" }] }), { businessId, phone: "+19005550100" })).resolves.toBe("transfer_number_type_unsupported");
  });
});

function chain(rows: unknown[]) {
  const node: Record<string, unknown> = {};
  for (const method of ["from", "where", "limit", "orderBy", "for"]) node[method] = () => node;
  node.then = (onFulfilled: (value: unknown[]) => unknown) => Promise.resolve(rows).then(onFulfilled);
  return node;
}

type Setup = {
  deploymentMode?: string;
  timezone?: string;
  partnerId?: string | null;
  live?: boolean;
  number?: unknown[];
  phone?: unknown[];
  attempt?: unknown[];
  email?: { email: string; emailVerified: boolean } | null;
  used?: boolean;
  deviceLimited?: boolean;
  deviceHash?: string | null;
  ipCountry?: string | null;
  /** The browser's time zone. By default, one in the request's country, or Toronto. */
  browserTimezone?: string | null;
  partnerMember?: boolean;
  websiteUrl?: string | null;
};

// A time zone in each country these tests browse from.
const ZONES: Record<string, string> = { CA: "America/Toronto", US: "America/New_York", VI: "America/St_Thomas", GU: "Pacific/Guam", AS: "Pacific/Pago_Pago", MP: "Pacific/Saipan", FR: "Europe/Paris", BD: "Asia/Dhaka", IR: "Asia/Tehran", CU: "America/Havana", KP: "Asia/Pyongyang", SY: "Asia/Damascus" };
const zoneFor = (country: string | null) => ZONES[country?.toUpperCase() ?? ""] ?? "America/Toronto";

const ownerEmail = { email: "owner@example.invalid", emailVerified: true };

/** The trial outlook for a business, with the reads it makes in the order it makes them. */
function outlook({ deploymentMode = "cloud", timezone = "America/Toronto", partnerId = null, live = false, number = [], phone = [{ phone: null }], attempt = [], email = ownerEmail, used = false, deviceLimited = false, deviceHash = "device-hash", ipCountry = "CA", browserTimezone = zoneFor(ipCountry), partnerMember, websiteUrl = null }: Setup = {}) {
  mocks.loadEntitlement.mockResolvedValue({ live });
  // verifiedPhone reads the phone's attempts only when the account has one.
  const hasPhone = Boolean((phone[0] as { phone?: string | null } | undefined)?.phone);
  // The outlook reads these in order: business, number, email, phone, attempts.
  const rows = [[{ deploymentMode, timezone, partnerId, websiteUrl }], number, email === null ? [] : [email], phone, ...(hasPhone ? [attempt] : [])];
  let trialReads = 0;
  const tx = {
    select: () => chain(rows.shift() ?? []),
    // The definer functions, in order: the trial used, the device.
    execute: vi.fn(async () => ({ rows: [{ used: [used, deviceLimited][trialReads++] ?? false }] })),
  };
  return onboardingNumberTrialOutlookInTransaction(tx as never, { userId: "user-1", businessId: "business-1", ipCountry, browserTimezone, deviceHash, ...(partnerMember === undefined ? {} : { partnerMember }) }).then((result) => ({ result, tx }));
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("the number step's trial outlook", () => {
  it("sends unpaid direct businesses to paid plans by default when free trial numbers are disabled", async () => {
    expect((await outlook()).result).toEqual({ verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" });
    expect((await outlook({ live: true })).result).toEqual({ verificationNeeded: false, refusal: null });
    expect((await outlook({ partnerId: "partner-1" })).result).toEqual({ verificationNeeded: true, refusal: null });
  });

  describe("when HOST_FREE_NUMBER_TRIALS_ENABLED=true", () => {
    beforeEach(() => { vi.stubEnv("HOST_FREE_NUMBER_TRIALS_ENABLED", "true"); });

    it("asks for a mobile before every trial, from a known network too", async () => {
    const { result } = await outlook();
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it.each([null, "", "X", "XX", "T1"])("asks for a mobile when cf-ipcountry is %s", async (ipCountry) => {
    const { result } = await outlook({ ipCountry });
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("accepts any trial country Cloudflare reports", async () => {
    const { result } = await outlook({ ipCountry: "us" });
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("offers the plans before a search to someone in a country without trial numbers", async () => {
    expect((await outlook({ ipCountry: "FR", browserTimezone: "America/Toronto" })).result).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
    expect((await outlook({ ipCountry: "BD", browserTimezone: "America/Toronto" })).result).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
  });

  it("leaves a browser in a country without numbers to the way on without one, whatever the network says", async () => {
    expect((await outlook({ ipCountry: "FR" })).result).toEqual({ verificationNeeded: false, refusal: null });
    expect((await outlook({ ipCountry: "US", browserTimezone: "Europe/Belgrade" })).result).toEqual({ verificationNeeded: false, refusal: null });
  });

  it("offers no number at all to a browser in a blocked country, whatever the network says", async () => {
    for (const browserTimezone of ["Asia/Dhaka", "Asia/Kolkata", "Asia/Singapore", "Africa/Cairo"]) {
      expect((await outlook({ ipCountry: "US", browserTimezone })).result, browserTimezone).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
    }
  });

  it("asks for a mobile when the browser's time zone and the network disagree on the country", async () => {
    expect((await outlook({ ipCountry: "US", browserTimezone: "America/Toronto" })).result).toEqual({ verificationNeeded: true, refusal: null });
    expect((await outlook({ ipCountry: "CA", browserTimezone: "America/Chicago" })).result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("goes by the network alone for a partner member's browser without a time zone", async () => {
    expect((await outlook({ ipCountry: "CA", browserTimezone: null, partnerMember: true })).result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("offers no number when the browser's time zone names no country", async () => {
    expect((await outlook({ browserTimezone: "Etc/UTC" })).result).toEqual({ verificationNeeded: false, refusal: "number_country_unknown" });
    expect((await outlook({ browserTimezone: null })).result).toEqual({ verificationNeeded: false, refusal: "number_country_unknown" });
  });

  it("lets a partner member setting up one of the partner's businesses go by the network alone", async () => {
    expect((await outlook({ browserTimezone: null, partnerMember: true })).result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("sends a browser in Australia, whose numbers are paid only, to the plans", async () => {
    vi.stubEnv("TWILIO_AU_BUNDLE_SID", "BU2");
    vi.stubEnv("TWILIO_AU_ADDRESS_SID", "AD2");
    expect((await outlook({ browserTimezone: "Australia/Sydney" })).result).toEqual({ verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" });
  });

  it("offers the plans to an owner whose verified mobile isn't from the browser's country", async () => {
    const { result } = await outlook({ phone: [{ phone: "+14165550123" }], attempt: [{ countryCode: "CA" }], ipCountry: "CA", browserTimezone: "America/New_York" });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
  });

  it("offers the plans to an owner whose verified mobile is in another country than the one they're in", async () => {
    const { result } = await outlook({ phone: [{ phone: "+14165550123" }], attempt: [{ countryCode: "CA" }], ipCountry: "US" });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
  });

  it.each(["IR", "CU", "KP", "SY"])("offers no number, paid or free, to someone in %s", async (ipCountry) => {
    expect((await outlook({ ipCountry })).result).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
    expect((await outlook({ ipCountry, live: true })).result).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
    expect((await outlook({ ipCountry, deploymentMode: "self_hosted_standard" })).result).toEqual({ verificationNeeded: false, refusal: "number_country_restricted" });
  });

  it("keeps a partner's business on its mobile verification in a sanctioned country", async () => {
    expect((await outlook({ ipCountry: "IR", partnerId: "partner-1" })).result).toEqual({ verificationNeeded: true, refusal: "number_country_restricted" });
  });

  it.each(["VI", "GU", "AS", "MP"])("offers a US territory's owner (%s) a trial, which is a US number", async (ipCountry) => {
    expect((await outlook({ ipCountry })).result).toEqual({ verificationNeeded: true, refusal: null });
    expect((await outlook({ ipCountry, phone: [{ phone: "+13405550123" }], attempt: [{ countryCode: "US" }] })).result).toEqual({ verificationNeeded: false, refusal: null });
    expect((await outlook({ ipCountry, phone: [{ phone: "+14165550123" }], attempt: [{ countryCode: "CA" }] })).result).toEqual({ verificationNeeded: false, refusal: "trial_country_mismatch" });
  });

  it("offers the plans before any text when this device already started a trial in the last 30 days", async () => {
    const { result, tx } = await outlook({ deviceLimited: true });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_device_limited" });
    expect(tx.execute).toHaveBeenCalledTimes(2);
  });

  it("skips the device check without a device cookie", async () => {
    const { result, tx } = await outlook({ deviceLimited: true, deviceHash: null });
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
    expect(tx.execute).toHaveBeenCalledTimes(1);
  });

  it("sends an unverified email to the plans until it verifies", async () => {
    const { result } = await outlook({ email: { email: "owner@example.invalid", emailVerified: false } });
    expect(result).toEqual({ verificationNeeded: false, refusal: "email_verification_required" });
  });

  it("sends a disposable email domain to the plans", async () => {
    const { result } = await outlook({ email: { email: "sam@mailinator.com", emailVerified: true } });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
  });

  it("sends a business whose website is a disposable inbox service to the plans", async () => {
    const { result } = await outlook({ websiteUrl: "https://tempomailusa.com/" });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_not_available" });
    expect((await outlook({ websiteUrl: "https://acmedental.ca/" })).result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("skips the phone on a live plan, which includes a number", async () => {
    const { result } = await outlook({ live: true });
    expect(result).toEqual({ verificationNeeded: false, refusal: null });
  });

  it("skips the phone on a self-hosted install, which buys its numbers", async () => {
    const { result } = await outlook({ deploymentMode: "self_hosted_standard" });
    expect(result).toEqual({ verificationNeeded: false, refusal: null });
  });

  it("keeps the phone for a partner's business, whose calls forward to it", async () => {
    const { result } = await outlook({ partnerId: "partner-1" });
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("skips the phone when the workspace already has a number", async () => {
    const { result } = await outlook({ number: [{ id: "number-1" }] });
    expect(result).toEqual({ verificationNeeded: false, refusal: null });
  });

  it("skips the phone when the owner already verified one", async () => {
    const { result } = await outlook({ phone: [{ phone: "+14165550123" }], attempt: [{ countryCode: "CA" }] });
    expect(result).toEqual({ verificationNeeded: false, refusal: null });
  });

  it("sends a used trial straight to the plans", async () => {
    const { result } = await outlook({ used: true });
    expect(result).toEqual({ verificationNeeded: false, refusal: "trial_already_used" });
  });

  it("lets the number's own country decide, so an Australian market still reaches the phone step", async () => {
    const { result } = await outlook({ timezone: "Australia/Sydney" });
    expect(result).toEqual({ verificationNeeded: true, refusal: null });
  });

  it("offers the plans to an owner whose verified mobile is from a country without trial numbers", async () => {
    vi.stubEnv("TWILIO_AU_BUNDLE_SID", "BU2");
    vi.stubEnv("TWILIO_AU_ADDRESS_SID", "AD2");
    const { result } = await outlook({ phone: [{ phone: "+61412345678" }], attempt: [{ countryCode: "AU" }], ipCountry: "CA" });
    expect(result).toEqual({ verificationNeeded: false, refusal: "dedicated_number_requires_paid_plan" });
  });
  });
});

describe("a trial claim's keyed marks", () => {
  const secret = "test-only-number-trial-mark-secret-0123456789";
  const tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ email: "owner@example.invalid", phone: "+14165550100" }] }) }) }) } as never;

  it("refuses the trial in production without a usable secret, so no mark keeps only an unsalted hash", async () => {
    for (const value of [undefined, "short", "replace-with-at-least-32-random-characters"]) {
      await expect(trialClaimMarkKeysInTransaction(tx, "user", { NODE_ENV: "production", NUMBER_TRIAL_MARK_SECRET: value })).rejects.toMatchObject({ code: "number_trial_unavailable", reason: "trial_not_available" });
    }
  });

  it("keys the claim with the secret, and passes no keys outside production without one", async () => {
    await expect(trialClaimMarkKeysInTransaction(tx, "user", { NODE_ENV: "production", NUMBER_TRIAL_MARK_SECRET: secret })).resolves.toMatchObject({ version: 1, userKey: expect.any(String), phoneKey: expect.any(String) });
    await expect(trialClaimMarkKeysInTransaction(tx, "user", { NODE_ENV: "test" })).resolves.toEqual({ version: null, userKey: null, phoneKey: null });
  });
});
