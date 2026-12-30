import { createHmac, randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// SIP webhook delivery, retries and Twilio's fallback against PostgreSQL.

const setup = vi.hoisted(() => {
  const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
  if (testUrl) {
    const url = new URL(testUrl);
    if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
      throw new Error("Live webhook integration tests require a dedicated local test database.");
    }
    const roleUrl = (role: string) => {
      const withRole = new URL(testUrl);
      withRole.searchParams.set("options", `-c role=${role}`);
      return withRole.toString();
    };
    process.env.DATABASE_URL = testUrl;
    process.env.LOBBYSTACK_APP_DATABASE_URL = roleUrl("lobbystack_app");
    process.env.LOBBYSTACK_WORKER_DATABASE_URL = roleUrl("lobbystack_worker");
    process.env.APP_BASE_URL = "https://desk.example.test";
    process.env.LIVE_PROTOTYPE_ENABLED = "true";
    process.env.TWILIO_AUTH_TOKEN = "twilio-test-token";
    // Billed outside LobbyStack, whatever the developer's environment says.
    delete process.env.STRIPE_CONNECT_SECRET_KEY;
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  }
  return { testUrl, unwrap: vi.fn(), reject: vi.fn(async () => undefined), accept: vi.fn(async () => undefined), attach: vi.fn(async () => undefined) };
});

vi.mock("server-only", () => ({}));
vi.mock("@lobbystack/agent-core/live/session", () => ({ buildPhoneSessionConfig: () => ({ model: "gpt-live-1.1", type: "live" }) }));
vi.mock("@/lib/live-prototype", () => ({
  attachWorkerToLiveSession: setup.attach,
  getLiveClient: () => ({ webhooks: { unwrap: setup.unwrap }, live: { sessions: { reject: setup.reject, accept: setup.accept } } }),
}));
// The worker's database, without the Redis snapshot cache.
vi.mock("@/lib/domain-context", async () => {
  const { getWorkerDatabase } = await import("@/lib/api-helpers");
  return { createWorkerDomainContext: () => ({ db: getWorkerDatabase().db }) };
});

import { agents, businessContextSnapshots, businesses, businessNotifications, calls, createDatabaseClient, partnerLifecycles, partners, phoneNumbers, productEvents, refusedCallForwards, unitEconomicsEvents, defaultAgentIdOf } from "@lobbystack/db";
import { finishLiveCall, startLivePhoneCall } from "@lobbystack/domain";
import { flushAfterResponse } from "@/lib/after-response";
import { getWorkerDatabase } from "@/lib/api-helpers";

import { POST as forwardCall } from "../../twilio/voice/route";
import { POST as incomingCall } from "./route";

const admin = setup.testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: setup.testUrl }) : undefined;
const partnerId = randomUUID();
const businessId = randomUUID();
const line = `+1416${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
const transfer = "+14165550188";
const DAY = 24 * 60 * 60_000;

/**
 * OpenAI telling the deployment a call to the business's number is ringing.
 * A call the owner forwarded from their own line names it in a Diversion
 * before the trunk's, or in History-Info.
 */
async function ring(forwarded: Array<{ name: string; value: string }> = [], sessionId = `rtc_${randomUUID()}`): Promise<string> {
  setup.unwrap.mockResolvedValueOnce({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: sessionId, sip_headers: [...forwarded, { name: "Diversion", value: `<sip:${line}@twilio.example>` }, { name: "From", value: "<sip:+14165550134@example.com>" }] } });
  const response = await incomingCall(new Request("https://desk.example.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
  expect(response.status).toBe(200);
  await flushAfterResponse();
  return sessionId;
}

/** A request to the voice webhook, signed as Twilio signs it: the full URL, query included, then the sorted fields. */
async function twilioVoice(params: Record<string, string>, query = ""): Promise<string> {
  const url = `https://desk.example.test/api/webhooks/twilio/voice${query}`;
  const signed = url + Object.keys(params).sort().map((key) => key + params[key]).join("");
  const signature = createHmac("sha1", "twilio-test-token").update(signed).digest("base64");
  const response = await forwardCall(new Request(url, { method: "POST", headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) }));
  return await response.text();
}

/** Twilio asking where the call the trunk failed over goes. */
async function failOver(callSid = `CA${randomUUID().replaceAll("-", "")}`): Promise<string> {
  return await twilioVoice({ CallSid: callSid, From: "+14165550134", To: line });
}

beforeAll(async () => {
  if (!admin) return;
  await admin.db.insert(partners).values({ id: partnerId, name: "Acme Reception", slug: `acme-${partnerId.slice(0, 8)}` });
  await admin.db.insert(businesses).values({ id: businessId, slug: `harbor-${businessId.slice(0, 8)}`, name: "Harbor Dental", timezone: "America/Toronto", businessType: "dental", partnerId });
  await admin.db.insert(phoneNumbers).values({ businessId, agentId: defaultAgentIdOf(businessId), e164: line, providerPhoneId: `PN${randomUUID().replaceAll("-", "")}`, status: "active" });
  // Adding the number gave the business its default agent.
  await admin.db.update(agents).set({ greeting: "Hi", tone: "warm", bookingPolicy: "Book", transferMode: "never", transferNumber: transfer }).where(and(eq(agents.businessId, businessId), eq(agents.isDefault, true)));
  await admin.db.insert(businessContextSnapshots).values({ businessId, version: "v1", snapshot: { businessId, greeting: "Hi" } });
  // The partner's tier ended 31 days ago, so the hourly job paused its businesses a day ago.
  await admin.db.insert(partnerLifecycles).values({ partnerId, state: "paused", since: new Date(Date.now() - DAY) });
});

afterAll(async () => {
  await flushAfterResponse();
  if (!admin) return;
  await admin.db.delete(businesses).where(inArray(businesses.id, [businessId]));
  await admin.db.delete(partners).where(eq(partners.id, partnerId));
  await admin.pool.end();
  const { getDatabase } = await import("@/lib/databases");
  await Promise.all(["lobbystack_app", "lobbystack_worker"].map(async (role) => await getDatabase(role as "lobbystack_app" | "lobbystack_worker").pool.end()));
});

describe.skipIf(!admin)("a call to a paused partner's business", () => {
  it("is rejected with 503 before it's answered, and Twilio's fallback forwards it to the transfer number", async () => {
    const sessionId = await ring();
    // Twilio fails a call over on 503, never on 486, which would leave the caller a busy signal.
    expect(setup.reject).toHaveBeenCalledWith(sessionId, { status_code: 503 });
    expect(setup.accept).not.toHaveBeenCalled();
    expect(await admin!.db.select({ id: calls.id }).from(calls).where(eq(calls.businessId, businessId))).toEqual([]);
    const callSid = `CA${randomUUID().replaceAll("-", "")}`;
    const forwardEnded = `https://desk.example.test/api/webhooks/twilio/voice?forwardEnded=${businessId}`;
    expect(await failOver(callSid)).toBe(`<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeLimit="1800" action="${forwardEnded}" method="POST">${transfer}</Dial></Response>`);
    // The forward counts toward the business's forwards at once until Twilio reports it over.
    const forward = async () => await admin!.db.select({ endedAt: refusedCallForwards.endedAt }).from(refusedCallForwards).where(and(eq(refusedCallForwards.businessId, businessId), eq(refusedCallForwards.providerCallId, callSid)));
    expect(await forward()).toEqual([{ endedAt: null }]);
    expect(await twilioVoice({ CallSid: callSid, From: "+14165550134", To: line, DialCallStatus: "completed", DialCallDuration: "42" }, `?forwardEnded=${businessId}`)).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect(await forward()).toEqual([{ endedAt: expect.any(Date) }]);
  });

  it("is answered again once the partner pays for a tier", async () => {
    await admin!.db.update(partnerLifecycles).set({ state: "active", since: new Date() }).where(eq(partnerLifecycles.partnerId, partnerId));
    setup.reject.mockClear();
    const sessionId = await ring();
    expect(setup.reject).not.toHaveBeenCalled();
    expect(setup.accept).toHaveBeenCalledWith(sessionId, expect.anything());
    expect(setup.attach).toHaveBeenCalledWith(expect.objectContaining({ sessionId, businessId, channel: "voice" }));
    expect(await admin!.db.select({ id: calls.id }).from(calls).where(eq(calls.businessId, businessId))).toHaveLength(1);
    // A call nobody forwarded names only our number, so nothing is learned.
    expect(await forwarding()).toEqual({ from: null, detected: false });
  });

  it("records which SIP header routed each call, without the numbers", async () => {
    const events = await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "voice.sip_routing_resolved")));
    // The refused call and the answered one.
    expect(events).toHaveLength(2);
    for (const { properties } of events) {
      expect(properties).toMatchObject({ businessId, routedBy: "diversion", carrier: "unknown", headers: ["diversion", "from"], diversionNumbers: 1, routedOutsideTo: true, noNumber: false });
      expect(JSON.stringify(properties)).not.toContain(line.slice(2));
      expect(JSON.stringify(properties)).not.toContain("4165550134");
    }
  });
});

/** What the business's number learned about forwarding, and the events that reported it. */
async function forwarding() {
  const [number] = await admin!.db.select({ from: phoneNumbers.forwardedFromE164, detectedAt: phoneNumbers.forwardingDetectedAt }).from(phoneNumbers).where(eq(phoneNumbers.businessId, businessId));
  return { from: number?.from ?? null, detected: Boolean(number?.detectedAt) };
}
async function forwardingEvents() {
  return await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "voice.forwarding_detected")));
}

describe.skipIf(!admin)("a call forwarded from the owner's line", () => {
  it("notes the line from the first forwarded call's Diversion, once, and reports it", async () => {
    await ring([{ name: "Diversion", value: "<sip:+14165550177@carrier.example>;reason=no-answer" }]);
    expect(await forwarding()).toEqual({ from: "+14165550177", detected: true });
    const [event] = await forwardingEvents();
    expect(event?.properties).toMatchObject({ businessId, source: "sip" });
    // Later forwarded calls, here through History-Info from another line, change nothing.
    await ring([{ name: "History-Info", value: "<sip:+14165550166@carrier.example>;index=1" }]);
    expect(await forwarding()).toEqual({ from: "+14165550177", detected: true });
    expect(await forwardingEvents()).toHaveLength(1);
    // The bell gets one update that forwarding works, naming the owner's line.
    const bell = await admin!.db.select({ kind: businessNotifications.kind, category: businessNotifications.category, params: businessNotifications.params }).from(businessNotifications).where(and(eq(businessNotifications.businessId, businessId), eq(businessNotifications.kind, "forwarding_detected")));
    expect(bell).toEqual([{ kind: "forwarding_detected", category: "update", params: expect.objectContaining({ from: "+14165550177" }) }]);
  });
});

describe.skipIf(!admin)("redelivery for a SIP call reserved before the upgrade", () => {
  it.each([
    { acceptError: undefined, initialModel: null, confirmedModel: undefined, model: "gpt-live-1.1", pricingVersion: "gpt-live-1.1-2026-11" },
    { acceptError: "Session already accepted", initialModel: null, confirmedModel: undefined, model: "gpt-live-1", pricingVersion: "gpt-live-1-2026-07" },
    { acceptError: "Accept response timed out", initialModel: null, confirmedModel: "gpt-live-1.1", model: "gpt-live-1.1", pricingVersion: "gpt-live-1.1-2026-11" },
    { acceptError: "Session already accepted", initialModel: "gpt-live-1", confirmedModel: "gpt-live-1.1", model: "gpt-live-1", pricingVersion: "gpt-live-1-2026-07" },
  ])("records $model after retry (accept error: $acceptError, stored: $initialModel)", async ({ acceptError, initialModel, confirmedModel, model, pricingVersion }) => {
    await admin!.db.update(partnerLifecycles).set({ state: "active", since: new Date() }).where(eq(partnerLifecycles.partnerId, partnerId));
    const domain = { db: getWorkerDatabase().db };
    const sessionId = `rtc_${randomUUID()}`;
    const { callId } = await startLivePhoneCall(domain, { businessId, sessionId, from: "+14165550134", to: line });
    await admin!.db.update(calls).set({ liveModel: initialModel }).where(eq(calls.id, callId));
    if (acceptError) setup.accept.mockRejectedValueOnce(new Error(acceptError));

    await ring([], sessionId);

    expect(setup.accept).toHaveBeenCalledWith(sessionId, { session: { model: "gpt-live-1.1", type: "live" } });
    expect(setup.attach).toHaveBeenCalledWith(expect.objectContaining({ callId, sessionId, resume: true }));
    const [call] = await admin!.db.select({ model: calls.liveModel }).from(calls).where(eq(calls.id, callId));
    expect(call?.model).toBe(acceptError ? initialModel : model);

    await finishLiveCall(domain, { businessId, callId, seconds: 90, end: "caller_finished", ...(confirmedModel ? { confirmedModel } : {}) });
    const [finishedCall] = await admin!.db.select({ model: calls.liveModel }).from(calls).where(eq(calls.id, callId));
    expect(finishedCall?.model).toBe(acceptError && !confirmedModel ? initialModel : model);
    const [event] = await admin!.db.select({ model: unitEconomicsEvents.model, pricingVersion: unitEconomicsEvents.pricingVersion, costUsd: unitEconomicsEvents.costUsd })
      .from(unitEconomicsEvents).where(eq(unitEconomicsEvents.eventKey, `voice_ai:live_session:${callId}`));
    expect(event).toEqual({ model, pricingVersion, costUsd: 0.075 });
  });
});
