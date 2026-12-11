import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { billingAccounts, businesses, businessNotifications, calls, contacts, createDatabaseClient, productEvents, refusedCallForwards } from "@lobbystack/db";

import { CONCURRENT_CALL_STALE_MS, REFUSED_CALL_FORWARD_STALE_MS, admitRefusedCallForward, checkWebCallRoom, endRefusedCallForward, sipCallKey } from "./concurrentCalls";
import { blockLiveCaller, finishLiveCall, startLivePhoneCall, startLiveWebCall } from "./liveCalls";

// The plan's limit on calls at once, against PostgreSQL. Each call commits
// through the worker role, as the admin's webhook and session route do, so
// two admissions can race for real.

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
  }
}
const roleUrl = (role: string) => {
  const withRole = new URL(testUrl!);
  withRole.searchParams.set("options", `-c role=${role}`);
  return withRole.toString();
};
const admin = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
const worker = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: roleUrl("lobbystack_worker") }) : undefined;
const context = { db: worker?.db as NonNullable<typeof worker>["db"] };
const created: string[] = [];
afterAll(async () => {
  if (created.length) await admin?.db.delete(businesses).where(inArray(businesses.id, created));
  await Promise.all([admin?.pool.end(), worker?.pool.end()]);
});

/** A cloud business on a plan, with `open` phone calls in progress, each started `ageMs` ago. */
async function business(input: { plan: "free_cloud" | "starter" | "pro"; open?: number; ageMs?: number }) {
  const businessId = randomUUID();
  created.push(businessId);
  await admin!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Calls at once test", timezone: "UTC", businessType: "test", telemetryEnabled: true });
  if (input.plan !== "free_cloud") await admin!.db.insert(billingAccounts).values({ businessId, billingKey: `test:${businessId}`, plan: input.plan, subscriptionState: "active", billingInterval: "month" });
  for (let index = 0; index < (input.open ?? 0); index += 1) await openCall(businessId, input.ageMs ?? 60_000);
  return businessId;
}

/** A call in progress the way an earlier delivery left it: started, never ended. */
async function openCall(businessId: string, ageMs = 60_000) {
  const [row] = await admin!.db.insert(calls).values({ businessId, provider: "openai_live", providerCallId: `live_${randomUUID()}`, transport: "voice", status: "started", startedAt: new Date(Date.now() - ageMs) }).returning({ id: calls.id });
  return row!.id;
}

const ring = (businessId: string, from?: string) => startLivePhoneCall(context, { businessId, sessionId: `live_${randomUUID()}`, ...(from ? { from } : {}), to: "+15815550100" });
const browserCall = (businessId: string, billable = true) => startLiveWebCall(context, { businessId, sessionId: `live_${randomUUID()}`, widgetId: "lobbystack-dashboard-test-call", billable });
const callSid = () => `CA${randomUUID().replace(/-/g, "")}`;
const forward = (businessId: string, providerCallId: string, now?: Date) => admitRefusedCallForward(context, { businessId, providerCallId, ...(now ? { now } : {}) });
/** Forwards in progress, as earlier admissions left them, each started `ageMs` ago. */
const openForwards = async (businessId: string, count: number, ageMs = 60_000) => {
  for (let index = 0; index < count; index += 1) await admin!.db.insert(refusedCallForwards).values({ businessId, providerCallId: callSid(), startedAt: new Date(Date.now() - ageMs) });
};
const forwards = async (businessId: string) => await admin!.db.select({ providerCallId: refusedCallForwards.providerCallId, endedAt: refusedCallForwards.endedAt }).from(refusedCallForwards).where(eq(refusedCallForwards.businessId, businessId));
const openCount = async (businessId: string) => (await admin!.db.select({ id: calls.id }).from(calls).where(and(eq(calls.businessId, businessId), eq(calls.status, "started")))).length;

describe.skipIf(!testUrl)("calls at once against PostgreSQL", () => {
  it("admits a call under the plan's limit", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false, blocked: false });
    expect(await openCount(businessId)).toBe(5);
  });

  it("refuses the next call at the limit, and leaves no record of it", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    await expect(ring(businessId, "+14165550134")).rejects.toMatchObject({ status: 429, code: "concurrent_call_limit_reached", limit: 5, plan: "free_cloud" });
    expect(await openCount(businessId)).toBe(5);
    expect(await admin!.db.select({ id: contacts.id }).from(contacts).where(eq(contacts.businessId, businessId))).toEqual([]);
  });

  it("counts browser calls with phone calls, on Starter's 10", async () => {
    const businessId = await business({ plan: "starter", open: 8 });
    await expect(browserCall(businessId)).resolves.toMatchObject({ callId: expect.any(String) });
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live" })).resolves.toBeNull();
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false });
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live" })).resolves.toEqual({ limit: 10, plan: "starter" });
    await expect(browserCall(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached", limit: 10 });
    await expect(ring(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached", limit: 10 });
  });

  it("never refuses a call on Pro", async () => {
    const businessId = await business({ plan: "pro", open: 25 });
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false });
    await expect(browserCall(businessId)).resolves.toMatchObject({ callId: expect.any(String) });
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live" })).resolves.toBeNull();
  });

  it("admits exactly one of two calls that arrive together for the last slot", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    // Hold the business's admission lock so both calls are waiting on it before either counts.
    const blocker = await admin!.pool.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`concurrent-calls:${businessId}`]);
      pending = Promise.allSettled([ring(businessId, "+14165550135"), ring(businessId, "+14165550136")]);
      await vi.waitFor(async () => {
        const result = await blocker.query("select count(*)::int as waiting from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))");
        expect(result.rows[0].waiting).toBe(2);
      }, { timeout: 5_000 });
      await blocker.query("commit");
      const results = await pending;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "concurrent_call_limit_reached" });
      expect(await openCount(businessId)).toBe(5);
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await pending;
    }
  });

  it("frees a slot when a call ends", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    const last = await ring(businessId);
    await expect(ring(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    await finishLiveCall(context, { businessId, callId: last.callId, seconds: 42, end: "caller_finished" });
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false });
  });

  it("doesn't count a call left open past the longest call a plan allows", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    await openCall(businessId, CONCURRENT_CALL_STALE_MS + 60_000);
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false });
    // A call still within that time counts.
    await openCall(businessId, CONCURRENT_CALL_STALE_MS - 60_000);
    await expect(ring(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
  });

  it("still hangs up on a blocked caller at the limit, and doesn't count the call", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    const first = await ring(businessId, "+14165550137");
    await blockLiveCaller(context, { businessId, callId: first.callId });
    await finishLiveCall(context, { businessId, callId: first.callId, seconds: 30, end: "abuse" });
    const blocked = await ring(businessId, "+14165550137");
    expect(blocked).toMatchObject({ blocked: true });
    // The webhook ends the blocked call after rejecting it; until then it holds no slot.
    await expect(ring(businessId)).resolves.toMatchObject({ blocked: false });
  });

  it("returns a retried delivery's call even at the limit", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    const sessionId = `live_${randomUUID()}`;
    const first = await startLivePhoneCall(context, { businessId, sessionId, to: "+15815550100" });
    await expect(startLivePhoneCall(context, { businessId, sessionId, to: "+15815550100" })).resolves.toMatchObject({ callId: first.callId, duplicate: true });
  });

  it("leaves calls that use no minutes, such as the host's prospect demos, unlimited", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    await expect(browserCall(businessId, false)).resolves.toMatchObject({ callId: expect.any(String) });
  });

  it("leaves the landing site's demo unlimited while it still counts its minutes", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    const demo = await startLiveWebCall(context, { businessId, sessionId: `live_${randomUUID()}`, widgetId: "lobbystack-landing", billable: true, limitCallsAtOnce: false });
    const [row] = await admin!.db.select({ billingExcluded: calls.billingExcluded }).from(calls).where(eq(calls.id, demo.callId));
    expect(row).toEqual({ billingExcluded: false });
    // Its call still takes a slot from the business's own callers.
    await expect(ring(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
  });

  it("records a refused dashboard test call without telling the admins, who already see the error", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    await expect(startLiveWebCall(context, { businessId, sessionId: `live_${randomUUID()}`, widgetId: "lobbystack-dashboard-test-call", billable: true, notifyCallsAtLimit: false })).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live", notify: false })).resolves.toEqual({ limit: 5, plan: "free_cloud" });
    const events = await admin!.db.select({ id: productEvents.id }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "voice.concurrent_limit_reached")));
    expect(events).toHaveLength(2);
    expect(await admin!.db.select({ id: businessNotifications.id }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId))).toEqual([]);
    // A real caller refused the same day still posts it.
    await expect(ring(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    expect(await admin!.db.select({ kind: businessNotifications.kind }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId))).toEqual([{ kind: "calls_at_limit" }]);
  });

  it("records a refused call as voice.concurrent_limit_reached and tells the business's admins once a day", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    await expect(ring(businessId, "+14165550138")).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    await expect(browserCall(businessId)).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live" })).resolves.toEqual({ limit: 5, plan: "free_cloud" });
    const events = await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "voice.concurrent_limit_reached")));
    expect(events.map((event) => event.properties)).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: "voice", provider: "openai_live", plan: "free_cloud", limit: 5 }),
      expect.objectContaining({ channel: "web_voice", provider: "openai_live", plan: "free_cloud", limit: 5 }),
    ]));
    expect(events).toHaveLength(3);
    // No caller details.
    expect(JSON.stringify(events)).not.toContain("4165550138");
    const notes = await admin!.db.select({ kind: businessNotifications.kind, params: businessNotifications.params, href: businessNotifications.href }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId));
    expect(notes).toEqual([{ kind: "calls_at_limit", params: { limit: 5 }, href: null }]);
  });

  it("records a carrier's retry of a refused call once, by its SIP Call-ID", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    const retry = (sipCallId: string) => startLivePhoneCall(context, { businessId, sessionId: `live_${randomUUID()}`, to: "+15815550100", sipCallId });
    await expect(retry("3c26b5f2-1a@telnyx")).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    await expect(retry("3c26b5f2-1a@telnyx")).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    const events = async () => await admin!.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "voice.concurrent_limit_reached")));
    expect(await events()).toEqual([{ properties: expect.objectContaining({ sipCallKey: sipCallKey("3c26b5f2-1a@telnyx") }) }]);
    expect(JSON.stringify(await events())).not.toContain("3c26b5f2");
    // Another caller is another call.
    await expect(retry("9f00e1d4-2b@telnyx")).rejects.toMatchObject({ code: "concurrent_call_limit_reached" });
    expect(await events()).toHaveLength(2);
  });

  it("forwards the next call when the business is on all its calls at once", async () => {
    const businessId = await business({ plan: "free_cloud", open: 5 });
    const sid = callSid();
    await expect(forward(businessId, sid)).resolves.toBeNull();
    expect(await forwards(businessId)).toEqual([{ providerCallId: sid, endedAt: null }]);
  });

  it("leaves a call's slot free while a forward is open", async () => {
    const businessId = await business({ plan: "free_cloud", open: 4 });
    await openForwards(businessId, 5);
    await expect(checkWebCallRoom(context, { businessId, provider: "openai_live" })).resolves.toBeNull();
    await expect(ring(businessId)).resolves.toMatchObject({ duplicate: false });
  });

  it("gives a forward a busy signal when the business is on all its forwards at once, and records nothing", async () => {
    const businessId = await business({ plan: "free_cloud" });
    await openForwards(businessId, 5);
    const sid = callSid();
    await expect(forward(businessId, sid)).resolves.toEqual({ limit: 5, plan: "free_cloud" });
    expect((await forwards(businessId)).map((row) => row.providerCallId)).not.toContain(sid);
    expect(await forwards(businessId)).toHaveLength(5);
  });

  it("counts a forward while it's open, and frees its slot when Twilio reports it over", async () => {
    const businessId = await business({ plan: "starter" });
    await openForwards(businessId, 9);
    const sid = callSid();
    await expect(forward(businessId, sid)).resolves.toBeNull();
    await expect(forward(businessId, callSid())).resolves.toEqual({ limit: 10, plan: "starter" });
    await endRefusedCallForward(context, { businessId, providerCallId: sid });
    expect(await forwards(businessId)).toContainEqual({ providerCallId: sid, endedAt: expect.any(Date) });
    await expect(forward(businessId, callSid())).resolves.toBeNull();
  });

  it("admits a retried forward webhook at the limit without counting it twice", async () => {
    const businessId = await business({ plan: "free_cloud" });
    await openForwards(businessId, 4);
    const sid = callSid();
    await expect(forward(businessId, sid)).resolves.toBeNull();
    await expect(forward(businessId, sid)).resolves.toBeNull();
    expect(await forwards(businessId)).toHaveLength(5);
  });

  it("admits exactly one of two forwards that arrive together for the last slot", async () => {
    const businessId = await business({ plan: "free_cloud" });
    await openForwards(businessId, 4);
    // Hold the business's admission lock so both forwards are waiting on it before either counts.
    const blocker = await admin!.pool.connect();
    let pending: Promise<unknown[]> | undefined;
    try {
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`concurrent-calls:${businessId}`]);
      pending = Promise.all([forward(businessId, callSid()), forward(businessId, callSid())]);
      await vi.waitFor(async () => {
        const result = await blocker.query("select count(*)::int as waiting from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))");
        expect(result.rows[0].waiting).toBe(2);
      }, { timeout: 5_000 });
      await blocker.query("commit");
      expect(await pending).toEqual(expect.arrayContaining([null, { limit: 5, plan: "free_cloud" }]));
      expect(await forwards(businessId)).toHaveLength(5);
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await pending;
    }
  });

  it("stops counting a forward whose end never arrived, and deletes it with the next forward", async () => {
    const businessId = await business({ plan: "free_cloud" });
    const lost = callSid();
    await expect(forward(businessId, lost, new Date(Date.now() - REFUSED_CALL_FORWARD_STALE_MS - 60_000))).resolves.toBeNull();
    // Forwards still within that time count.
    await openForwards(businessId, 3, REFUSED_CALL_FORWARD_STALE_MS - 60_000);
    await expect(forward(businessId, callSid())).resolves.toBeNull();
    // The admitted forward cleared the stale one.
    expect((await forwards(businessId)).map((row) => row.providerCallId)).not.toContain(lost);
    await expect(forward(businessId, callSid())).resolves.toBeNull();
    await expect(forward(businessId, callSid())).resolves.toEqual({ limit: 5, plan: "free_cloud" });
  });

  it("never refuses a forward on Pro", async () => {
    const businessId = await business({ plan: "pro", open: 25 });
    await openForwards(businessId, 25);
    await expect(forward(businessId, callSid())).resolves.toBeNull();
  });
});
