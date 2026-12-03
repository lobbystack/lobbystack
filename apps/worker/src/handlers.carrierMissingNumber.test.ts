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
  // Twilio's client: every call on the number answers as the test says.
  const numberResource = { fetch: vi.fn(), update: vi.fn(), remove: vi.fn() };
  const client = { incomingPhoneNumbers: vi.fn(() => numberResource), trunking: { v1: { trunks: vi.fn(() => ({ phoneNumbers: Object.assign(vi.fn(() => ({ remove: vi.fn() })), { create: vi.fn() }) })) } } };
  // The worker's updates to phone_numbers: the reclaim's claim returns the number, and each set is kept.
  const sets: Array<Record<string, unknown>> = [];
  const claimed = { id: "", providerPhoneId: "PN1", carrier: "twilio" as string, e164: "+15145550100", reclaimReason: "trial" };
  const tx = {
    update: () => ({ set: (values: Record<string, unknown>) => {
      sets.push(values);
      return { where: () => Object.assign(Promise.resolve([]), { returning: async () => [claimed] }) };
    } }),
  };
  return { numberResource, client, sets, claimed, tx };
});

vi.mock("twilio", () => ({ default: vi.fn(() => mocks.client) }));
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
const notFound = () => Object.assign(new Error("The requested resource was not found"), { status: 404, code: 20404 });
const serverError = () => Object.assign(new Error("Twilio is unavailable."), { status: 503 });

/** The real adapters over a fake carrier API. Twilio's comes from the mocked client; Telnyx answers every request with `status`. */
function carrier(id: CarrierId, telnyxStatus = 404): CarrierAdapters {
  if (id === "twilio") return createTwilioCarrier(env, new TwilioProvider({ accountSid: "AC_test", authToken: "secret" }))!;
  const fetch = (async () => new Response(JSON.stringify({ errors: [{ code: "10005", title: "Resource not found" }] }), { status: telnyxStatus })) as typeof globalThis.fetch;
  return createTelnyxCarrier(env, { client: new TelnyxClient({ apiKey: "KEY", fetch }) })!;
}
const telephony = (adapters: CarrierAdapters) => ({ forNumber: (id: string | null | undefined) => (id === adapters.carrier ? adapters : undefined) }) as never;
const job = (type: JobEnvelope["type"], businessId: string | null, payload: Record<string, unknown>): JobEnvelope => ({ jobId: randomUUID(), type, queue: "maintenance", businessId, payload, trace: {}, idempotencyKey: randomUUID(), scheduled: false });
const domain = { db: {} as never };

beforeEach(() => {
  mocks.sets.length = 0;
  mocks.numberResource.fetch.mockRejectedValue(notFound());
  mocks.numberResource.update.mockRejectedValue(notFound());
  mocks.numberResource.remove.mockRejectedValue(notFound());
});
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

  it("fails as before on any other carrier error", async () => {
    mocks.numberResource.fetch.mockRejectedValue(serverError());
    vi.mocked(desiredNumberRouting).mockResolvedValue({ mode: "fallback", providerPhoneId: "PN1", e164: "+15145550100", carrier: "twilio", carrierConnectionId: null });
    await expect(handleJob(job("phoneNumber.route", randomUUID(), { phoneNumberId: randomUUID() }), { domain, telephony: telephony(carrier("twilio")) })).rejects.toThrow("Twilio is unavailable.");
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

  it("puts the number back and fails on any other carrier error", async () => {
    mocks.numberResource.remove.mockRejectedValue(serverError());
    const phoneNumberId = randomUUID();
    Object.assign(mocks.claimed, { id: phoneNumberId, carrier: "twilio" });
    await expect(handleJob(job("phoneNumber.reclaim", randomUUID(), { phoneNumberId }), { domain, telephony: telephony(carrier("twilio")) })).rejects.toThrow("Twilio is unavailable.");
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
    expect(mocks.sets.map((values) => values.status)).toEqual(["reclaiming", "active"]);
  });
});

describe("phoneNumber.releaseDeleted on a number the carrier no longer has", () => {
  it.each(["twilio", "telnyx"] as const)("skips the %s release, with no row left to mark", async (id) => {
    await expect(handleJob(job("phoneNumber.releaseDeleted", null, { providerPhoneId: "PN1", e164: "+15145550100", carrier: id }), { domain, telephony: telephony(carrier(id)) })).resolves.toEqual({ status: "skipped", entityId: "PN1" });
    expect(markNumberMissingAtCarrier).not.toHaveBeenCalled();
  });

  it("fails as before on any other carrier error", async () => {
    mocks.numberResource.remove.mockRejectedValue(serverError());
    await expect(handleJob(job("phoneNumber.releaseDeleted", null, { providerPhoneId: "PN1", e164: "+15145550100", carrier: "twilio" }), { domain, telephony: telephony(carrier("twilio")) })).rejects.toThrow("Twilio is unavailable.");
  });
});
