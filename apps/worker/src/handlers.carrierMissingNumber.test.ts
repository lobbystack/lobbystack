import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { desiredNumberRouting, markNumberMissingAtCarrier } from "@lobbystack/domain";
import { createTelnyxCarrier } from "@lobbystack/providers/telnyx/telnyxCarrier";
import { TelnyxClient } from "@lobbystack/providers/telnyx/telnyxClient";
import type { CarrierAdapters, CarrierId } from "@lobbystack/providers/telephony/types";
import { createTwilioCarrier } from "@lobbystack/providers/twilio/twilioCarrier";
import { TwilioProvider } from "@lobbystack/providers/twilio/twilioProvider";

const mocks = vi.hoisted(() => {
  // The worker's updates to phone_numbers: the reclaim's claim returns the number, and each set is kept.
  const sets: Array<Record<string, unknown>> = [];
  const claimed = { id: "", providerPhoneId: "PN1", carrier: "twilio" as string, e164: "+15145550100", reclaimReason: "trial" };
  const tx = {
    update: () => ({ set: (values: Record<string, unknown>) => {
      sets.push(values);
      return { where: () => Object.assign(Promise.resolve([]), { returning: async () => [claimed] }) };
    } }),
  };
  return { sets, claimed, tx };
});

vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/db")>(),
  withBusinessTransaction: async (_db: unknown, _scope: unknown, callback: (tx: unknown) => unknown) => await callback(mocks.tx),
}));
vi.mock("@lobbystack/domain", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/domain")>(),
  desiredNumberRouting: vi.fn(),
  resolveRefusedCallForward: vi.fn(async () => null),
  markNumberMissingAtCarrier: vi.fn(async () => true),
}));

import { handleJob } from "./handlers";

const env = { APP_BASE_URL: "https://app.example.test", TWILIO_ACCOUNT_SID: "AC_test", TWILIO_AUTH_TOKEN: "secret", TWILIO_SIP_TRUNK_SID: "TK1", TELNYX_API_KEY: "KEY", OPENAI_PROJECT_ID: "proj_abc", TELNYX_TEXML_APPLICATION_ID: "texml_1" };

/**
 * The real adapters over a fake carrier API. Every request on the number
 * answers with `numberStatus`, while the account check (SIP trunk on Twilio,
 * TeXML application on Telnyx) answers with `account`.
 */
function carrier(id: CarrierId, numberStatus = 404, account: number | "unreachable" = 200): CarrierAdapters {
  if (id === "twilio") {
    const fakeFetch = (async (input: URL | RequestInfo) => {
      const url = String(input);
      if (url.includes("/Trunks/TK1")) {
        if (account === "unreachable") throw Object.assign(new Error("getaddrinfo ENOTFOUND trunking.twilio.com"), { code: "ENOTFOUND" });
        if (account === 200) return new Response(JSON.stringify({ sid: "TK1" }), { status: 200 });
        return new Response(
          JSON.stringify(account === 401 ? { code: 20003, message: "Authenticate" } : { code: 20404, message: "The requested resource was not found" }),
          { status: account },
        );
      }
      if (numberStatus === 404) return new Response(JSON.stringify({ code: 20404, message: "The requested resource was not found" }), { status: 404 });
      return new Response(JSON.stringify({ message: "Twilio is unavailable." }), { status: numberStatus });
    }) as typeof globalThis.fetch;
    return createTwilioCarrier(env, new TwilioProvider({ accountSid: "AC_test", authToken: "secret", fetch: fakeFetch }))!;
  }
  const fakeFetch = (async (input: URL | RequestInfo) => {
    if (String(input).includes("/texml_applications/texml_1")) {
      if (account === "unreachable") throw new TypeError("fetch failed");
      if (account === 200) return new Response(JSON.stringify({ data: { id: "texml_1" } }));
      return new Response(JSON.stringify({ errors: [{ code: account === 401 ? "10009" : "10005" }] }), { status: account });
    }
    return new Response(JSON.stringify({ errors: [{ code: "10005", title: "Resource not found" }] }), { status: numberStatus });
  }) as typeof globalThis.fetch;
  return createTelnyxCarrier(env, { client: new TelnyxClient({ apiKey: "KEY", fetch: fakeFetch }) })!;
}
const telephony = (adapters: CarrierAdapters) => ({ forNumber: (id: string | null | undefined) => (id === adapters.carrier ? adapters : undefined) }) as never;
const job = (type: JobEnvelope["type"], businessId: string | null, payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type, queue: "maintenance", businessId, payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false });
const domain = { db: {} as never };

beforeEach(() => {
  mocks.sets.length = 0;
});

/** Makes the account check fail as `failure` says, on both carriers' adapters. */
function unconfirmedCarrier(id: CarrierId, failure: 404 | 401 | "unreachable"): CarrierAdapters {
  return carrier(id, 404, failure);
}
const failures = (["twilio", "telnyx"] as const).flatMap((id) => ([404, 401, "unreachable"] as const).map((failure) => [id, failure] as const));
afterEach(() => { vi.clearAllMocks(); });

describe("phoneNumber.route on a number the carrier no longer has", () => {
  it.each(["twilio", "telnyx"] as const)("marks the %s number released and skips the job", async (id) => {
    const businessId = randomUUID(); const phoneNumberId = randomUUID();
    vi.mocked(desiredNumberRouting).mockResolvedValue({ mode: "fallback", providerPhoneId: "PN1", e164: "+15145550100", carrier: id, carrierConnectionId: null });
    await expect(handleJob(job("phoneNumber.route", businessId, { phoneNumberId }), { domain, telephony: telephony(carrier(id)) })).resolves.toEqual({ status: "skipped", entityId: phoneNumberId });
    expect(markNumberMissingAtCarrier).toHaveBeenCalledWith(domain, { businessId, phoneNumberId, carrier: id, job: "route" });
    // No routing is saved for it.
    expect(mocks.sets).toEqual([]);
  });

  it.each(failures)("leaves the %s number alone and fails when the account check answers %s", async (id, failure) => {
    vi.mocked(desiredNumberRouting).mockResolvedValue({ mode: "fallback", providerPhoneId: "PN1", e164: "+15145550100", carrier: id, carrierConnectionId: null });
    await expect(handleJob(job("phoneNumber.route", randomUUID(), { phoneNumberId: randomUUID() }), { domain, telephony: telephony(unconfirmedCarrier(id, failure)) })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError", message: expect.stringContaining("The number is left as it is.") });
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
    expect(mocks.sets).toEqual([]);
  });

  it("fails as before on any other carrier error", async () => {
    vi.mocked(desiredNumberRouting).mockResolvedValue({ mode: "fallback", providerPhoneId: "PN1", e164: "+15145550100", carrier: "twilio", carrierConnectionId: null });
    await expect(handleJob(job("phoneNumber.route", randomUUID(), { phoneNumberId: randomUUID() }), { domain, telephony: telephony(carrier("twilio", 503)) })).rejects.toThrow("Twilio is unavailable.");
    vi.mocked(desiredNumberRouting).mockResolvedValue({ mode: "fallback", providerPhoneId: "PN1", e164: "+15145550100", carrier: "telnyx", carrierConnectionId: null });
    await expect(handleJob(job("phoneNumber.route", randomUUID(), { phoneNumberId: randomUUID() }), { domain, telephony: telephony(carrier("telnyx", 500)) })).rejects.toMatchObject({ name: "TelnyxApiError", status: 500 });
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });
});

describe("phoneNumber.reclaim on a number the carrier no longer has", () => {
  it.each(["twilio", "telnyx"] as const)("marks the %s number released and completes the job", async (id) => {
    const businessId = randomUUID(); const phoneNumberId = randomUUID();
    Object.assign(mocks.claimed, { id: phoneNumberId, carrier: id });
    await expect(handleJob(job("phoneNumber.reclaim", businessId, { phoneNumberId }), { domain, telephony: telephony(carrier(id)) })).resolves.toEqual({ status: "completed", entityId: phoneNumberId });
    expect(markNumberMissingAtCarrier).toHaveBeenCalledWith(domain, { businessId, phoneNumberId, carrier: id, job: "release" });
    // The number isn't put back to active for the next sweep to try again.
    expect(mocks.sets.map((values) => values.status)).toEqual(["reclaiming"]);
  });

  it.each(failures)("puts the %s number back and fails when the account check answers %s", async (id, failure) => {
    const phoneNumberId = randomUUID();
    Object.assign(mocks.claimed, { id: phoneNumberId, carrier: id });
    await expect(handleJob(job("phoneNumber.reclaim", randomUUID(), { phoneNumberId }), { domain, telephony: telephony(unconfirmedCarrier(id, failure)) })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
    expect(mocks.sets.map((values) => values.status)).toEqual(["reclaiming", "active"]);
  });

  it("puts the number back and fails on any other carrier error", async () => {
    const phoneNumberId = randomUUID();
    Object.assign(mocks.claimed, { id: phoneNumberId, carrier: "twilio" });
    await expect(handleJob(job("phoneNumber.reclaim", randomUUID(), { phoneNumberId }), { domain, telephony: telephony(carrier("twilio", 503)) })).rejects.toThrow("Twilio is unavailable.");
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
    expect(mocks.sets.map((values) => values.status)).toEqual(["reclaiming", "active"]);
  });
});

describe("phoneNumber.releaseDeleted on a number the carrier no longer has", () => {
  it.each(["twilio", "telnyx"] as const)("skips the %s release, with no row left to mark", async (id) => {
    await expect(handleJob(job("phoneNumber.releaseDeleted", null, { providerPhoneId: "PN1", e164: "+15145550100", carrier: id }), { domain, telephony: telephony(carrier(id)) })).resolves.toEqual({ status: "skipped", entityId: "PN1" });
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it.each(failures)("fails the %s release when the account check answers %s", async (id, failure) => {
    await expect(handleJob(job("phoneNumber.releaseDeleted", null, { providerPhoneId: "PN1", e164: "+15145550100", carrier: id }), { domain, telephony: telephony(unconfirmedCarrier(id, failure)) })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
  });

  it("fails as before on any other carrier error", async () => {
    await expect(handleJob(job("phoneNumber.releaseDeleted", null, { providerPhoneId: "PN1", e164: "+15145550100", carrier: "twilio" }), { domain, telephony: telephony(carrier("twilio", 503)) })).rejects.toThrow("Twilio is unavailable.");
  });
});
