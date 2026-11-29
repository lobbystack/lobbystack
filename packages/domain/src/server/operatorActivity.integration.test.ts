import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { agents, appointments, businessMemberships, phoneNumbers, businesses, calls, contacts, conversations, createDatabaseClient, messages, services, staff, transcripts, users, widgetVisitors, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { DASHBOARD_TEST_CALL_WIDGET_ID, WIDGET_VOICE_ID } from "@lobbystack/shared";

import { getAnalytics, readAnalyticsResults } from "./analytics";
import { deleteContact, getContactDetail, listContacts } from "./contacts";
import { appendMessage, getOrCreateWidgetConversation, registerWidgetVisitor } from "./conversations";
import { hasPhoneCall, listCurrentAppointments, listPhoneLines, listRecentCalls, listUpcomingAppointments } from "./operatorActivity";
import { listCalls } from "./voice";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Operator activity integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  try {
    await client!.db.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

/** One business with a named phone caller, a phone-only caller, a web caller, and a website chat visitor. */
async function seed(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  const userId = randomUUID();
  const ids = { named: randomUUID(), phoneOnly: randomUUID(), webCaller: randomUUID(), chatVisitor: randomUUID() };
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Contact labels test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner" });
  await tx.insert(contacts).values([
    { id: ids.named, businessId, name: "Marie Tremblay", phone: "+14155550100", email: "marie@example.com" },
    { id: ids.phoneOnly, businessId, phone: "+14155550123" },
    { id: ids.webCaller, businessId },
    { id: ids.chatVisitor, businessId, email: "visitor@example.com" },
  ]);
  const call = async (contactId: string, transport: string, minutesAgo: number) => {
    const conversationId = randomUUID();
    await tx.insert(conversations).values({ id: conversationId, businessId, contactId, channel: "voice" });
    await tx.insert(calls).values({ businessId, conversationId, contactId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport, status: "completed", startedAt: new Date(Date.now() - minutesAgo * 60_000) });
  };
  await call(ids.named, "voice", 40);
  await call(ids.phoneOnly, "voice", 30);
  await call(ids.webCaller, "web_voice", 20);
  const smsConversationId = randomUUID();
  await tx.insert(conversations).values({ id: smsConversationId, businessId, contactId: ids.named, channel: "sms" });
  const visitorId = randomUUID();
  await tx.insert(widgetVisitors).values({ id: visitorId, businessId, contactId: ids.chatVisitor, email: "visitor@example.com" });
  // Website chats name their contact, as they do once the visitor is linked.
  const visitorChatId = randomUUID();
  const linkedChatId = randomUUID();
  await tx.insert(conversations).values([
    { id: visitorChatId, businessId, contactId: ids.chatVisitor, widgetVisitorId: visitorId, channel: "web_chat" },
    { id: linkedChatId, businessId, contactId: ids.chatVisitor, widgetVisitorId: visitorId, channel: "web_chat" },
  ]);
  const message = (conversationId: string, channel: string, direction: "inbound" | "outbound", minutesAgo: number) => ({ businessId, conversationId, channel, direction, body: `${channel} ${direction}`, createdAt: new Date(Date.now() - minutesAgo * 60_000) });
  await tx.insert(messages).values([
    message(smsConversationId, "sms", "inbound", 50),
    message(smsConversationId, "sms", "outbound", 49),
    message(visitorChatId, "web_chat", "inbound", 15),
    message(visitorChatId, "web_chat", "outbound", 14),
    message(visitorChatId, "dashboard", "outbound", 12),
    message(linkedChatId, "web_chat", "inbound", 5),
  ]);
  const [employee] = await tx.insert(staff).values({ businessId, name: "Sam", timezone: "UTC" }).returning();
  const [service] = await tx.insert(services).values({ businessId, name: "Consultation", slug: "consultation", durationMinutes: 30 }).returning();
  const startsAt = new Date(Date.now() + 86_400_000);
  await tx.insert(appointments).values({ businessId, contactId: ids.webCaller, staffId: employee!.id, serviceId: service!.id, startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000), timezone: "UTC", sourceChannel: "web_voice" });
  await tx.execute(sql`set local role lobbystack_app`);
  return { db: tx as unknown as Database, businessId, userId, ids };
}

describe.skipIf(!client)("operator contact and channel data under operator RLS", () => {
  it("lists the channels each contact used without changing names or numbers", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, ids } = await seed(tx);
      const result = await listContacts({ db }, { userId, businessId });
      const byId = new Map(result.contacts.map((contact) => [contact.id, contact]));
      expect(byId.get(ids.named)).toMatchObject({ name: "Marie Tremblay", phone: "+14155550100", email: "marie@example.com", channels: ["sms", "voice"] });
      expect(byId.get(ids.phoneOnly)).toMatchObject({ name: null, phone: "+14155550123", email: null, channels: ["voice"] });
      expect(byId.get(ids.webCaller)).toMatchObject({ name: null, phone: null, email: null, channels: ["web_voice"] });
      expect(byId.get(ids.chatVisitor)).toMatchObject({ name: null, phone: null, email: "visitor@example.com", channels: ["web_chat"] });

      const detail = await getContactDetail({ db }, { userId, businessId, contactId: ids.webCaller });
      expect(detail.channels).toEqual(["web_voice"]);
      expect(detail.contact).toMatchObject({ id: ids.webCaller, name: null, phone: null });
    });
  });

  it("counts website chat messages on the contact", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, ids } = await seed(tx);
      const result = await listContacts({ db }, { userId, businessId });
      const counts = new Map(result.contacts.map((contact) => [contact.id, Number(contact.messageCount)]));
      expect(Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, counts.get(id)]))).toEqual({ named: 2, phoneOnly: 0, webCaller: 0, chatVisitor: 4 });

      const detail = await getContactDetail({ db }, { userId, businessId, contactId: ids.chatVisitor });
      expect(detail.activityCounts).toEqual({ calls: 0, messages: 4, appointments: 0, conversations: 2 });
      expect(detail.messages.map((message) => [message.channel, message.direction])).toEqual([
        ["web_chat", "inbound"],
        ["dashboard", "outbound"],
        ["web_chat", "outbound"],
        ["web_chat", "inbound"],
      ]);

      const named = await getContactDetail({ db }, { userId, businessId, contactId: ids.named });
      expect(named.activityCounts).toEqual({ calls: 1, messages: 2, appointments: 0, conversations: 2 });
    });
  });

  it("gives website chats and web calls their own analytics channels and keeps the totals", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      // The staff reply in the website chat counts as website chat, not Other.
      expect(result.channels).toEqual({ phone_call: 2, web_call: 1, sms: 2, web_chat: 4, other: 0 });
      expect(Object.values(result.channels).reduce((sum, count) => sum + count, 0)).toBe(result.calls.current + result.messages.current);
    });
  });

  it("counts each agent's calls and chats in the period, an archived agent's included", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, ids } = await seed(tx);
      await tx.execute(sql`reset role`);
      const [frontDesk] = await tx.select().from(agents).where(and(eq(agents.businessId, businessId), eq(agents.isDefault, true)));
      const { id: _id, isDefault: _isDefault, createdAt: _createdAt, updatedAt: _updatedAt, ...settings } = frontDesk!;
      const [evening] = await tx.insert(agents).values({ ...settings, name: "Evening", isDefault: false }).returning({ id: agents.id });
      const [weekend] = await tx.insert(agents).values({ ...settings, name: "Weekend", isDefault: false }).returning({ id: agents.id });
      // The web call goes to Evening, and the phone-only caller's call to Weekend, which is archived since.
      await tx.update(calls).set({ agentId: evening!.id }).where(and(eq(calls.businessId, businessId), eq(calls.contactId, ids.webCaller)));
      await tx.update(calls).set({ agentId: weekend!.id }).where(and(eq(calls.businessId, businessId), eq(calls.contactId, ids.phoneOnly)));
      await tx.update(conversations).set({ agentId: evening!.id }).where(and(eq(conversations.businessId, businessId), eq(conversations.channel, "sms")));
      await tx.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, weekend!.id));
      await tx.execute(sql`set local role lobbystack_app`);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      expect(result.agents).toEqual([
        { id: frontDesk!.id, name: frontDesk!.name, archived: false, calls: 1, chats: 2 },
        { id: evening!.id, name: "Evening", archived: false, calls: 1, chats: 1 },
        { id: weekend!.id, name: "Weekend", archived: true, calls: 1, chats: 0 },
      ]);
      // Outside the period, every agent counts nothing and archived ones drop out.
      const earlier = await getAnalytics({ db }, { userId, businessId, from: new Date(from.getTime() - 2 * 86_400_000), to: new Date(from.getTime() - 86_400_000), previousFrom: new Date(from.getTime() - 3 * 86_400_000), granularity: "day" });
      expect(earlier.agents.map((agent) => [agent.name, agent.calls, agent.chats])).toEqual([[frontDesk!.name, 0, 0], ["Evening", 0, 0]]);
    });
  });

  it("counts open calls as live and a call open past its max duration as missed", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      await tx.execute(sql`reset role`);
      const open = (transport: string, minutesAgo: number) => ({ businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport, startedAt: new Date(Date.now() - minutesAgo * 60_000), ...(transport === "web_voice" ? { webCallMaxDurationMs: 300_000 } : {}) });
      await tx.insert(calls).values([open("voice", 2), open("web_voice", 1), open("web_voice", 60), open("voice", 3 * 60)]);
      await tx.execute(sql`set local role lobbystack_app`);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      expect(result.outcomes).toEqual([{ outcome: "completed", count: 3 }, { outcome: "transferred", count: 0 }, { outcome: "live", count: 2 }, { outcome: "missed", count: 2 }]);
    });
  });

  it("counts a call as transferred only once its transfer went out", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      await tx.execute(sql`reset role`);
      const ended = (status: string, transferState: string) => ({ businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "voice", status, transferState, startedAt: new Date(Date.now() - 10 * 60_000), endedAt: new Date(Date.now() - 9 * 60_000) });
      await tx.insert(calls).values([
        ended("completed", "requested"), ended("completed", "preparing"), ended("completed", "released"), ended("completed", "failed"),
        // A session that closed before OpenAI answered the REFER keeps "preparing".
        ended("completed", "referred"), ended("transferred", "completed"), ended("transferred", "preparing"),
      ]);
      await tx.execute(sql`set local role lobbystack_app`);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      expect(result.outcomes).toEqual([{ outcome: "completed", count: 7 }, { outcome: "transferred", count: 3 }, { outcome: "live", count: 0 }, { outcome: "missed", count: 0 }]);
    });
  });

  it("adds up booked value and time saved from the agent's own bookings and handled calls", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, userId, ids } = await seed(tx);
      await tx.execute(sql`reset role`);
      await tx.update(businesses).set({ currency: "EUR" }).where(eq(businesses.id, businessId));
      const [employee] = await tx.select({ id: staff.id }).from(staff).where(eq(staff.businessId, businessId));
      const priced = await tx.insert(services).values([
        { businessId, name: "Cut", slug: "cut", durationMinutes: 30, priceType: "fixed", priceMinor: 5_000 },
        { businessId, name: "Color", slug: "color", durationMinutes: 60, priceType: "range", priceMinor: 8_000, priceMaxMinor: 12_000, discountPercent: 25 },
        { businessId, name: "Quote", slug: "quote", durationMinutes: 30, priceType: "in_person" },
      ]).returning({ id: services.id });
      // Each booking takes its own hour, so none overlap for the one staff member.
      const booking = (hour: number, serviceId: string, sourceChannel: string, status = "confirmed") => {
        const startsAt = new Date(Date.now() + 2 * 86_400_000 + hour * 3_600_000);
        return { businessId, contactId: ids.named, staffId: employee!.id, serviceId, startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000), timezone: "UTC", sourceChannel, status };
      };
      await tx.insert(appointments).values([
        booking(0, priced[0]!.id, "voice"), booking(1, priced[1]!.id, "web_chat"), booking(2, priced[2]!.id, "voice"),
        booking(3, priced[0]!.id, "voice", "canceled"), booking(4, priced[0]!.id, "api"),
      ]);
      const ended = (seconds: number | null, values: Partial<typeof calls.$inferInsert> = {}) => {
        const startedAt = new Date(Date.now() - 30 * 60_000);
        return { businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "voice", status: "completed", startedAt, endedAt: new Date(startedAt.getTime() + (seconds ?? 95) * 1_000), providerDurationSeconds: seconds, ...values };
      };
      await tx.insert(calls).values([
        ended(120), ended(null), ended(60, { status: "transferred" }),
        ended(8), ended(300, { disposition: "spam_ended" }), ended(200, { billingExcluded: true }),
      ]);
      await tx.execute(sql`set local role lobbystack_app`);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db: tx as unknown as Database }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      // The seeded web call booking has no price, so only the fixed price and the discounted low end count.
      expect(result.bookedValue).toEqual({ currency: "EUR", current: 5_000 + 6_000, previous: 0 });
      expect(result.timeSavedSeconds).toEqual({ current: 120 + 95 + 60, previous: 0 });
      expect(result.callsWithoutTransferPercent).toEqual({ current: 66.7, previous: null });
      // Home reads the same figures for its own period.
      expect(await readAnalyticsResults(tx, { businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000) })).toEqual({ bookedValue: result.bookedValue, timeSavedSeconds: result.timeSavedSeconds, callsWithoutTransferPercent: result.callsWithoutTransferPercent });
    });
  });

  it("averages call length for the period and the one before, an open call counting as none", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      await tx.execute(sql`reset role`);
      // The seeded calls are open, so they count as 0 seconds.
      await tx.delete(calls).where(eq(calls.businessId, businessId));
      const call = (hoursAgo: number, seconds: number | null, values: Partial<typeof calls.$inferInsert> = {}) => {
        const startedAt = new Date(Date.now() - hoursAgo * 3_600_000);
        return { businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "voice", status: "completed", startedAt, endedAt: new Date(startedAt.getTime() + 90_000), providerDurationSeconds: seconds, ...values };
      };
      await tx.insert(calls).values([
        // This period: 120 s from the provider, 90 s measured, and a live call at 0 s.
        call(1, 120), call(2, null), call(3, null, { endedAt: null, status: "started" }),
        // The period before: 60 s, and a billing-excluded call Analytics leaves out.
        call(30, 60), call(31, 600, { billingExcluded: true }),
      ]);
      await tx.execute(sql`set local role lobbystack_app`);
      const to = new Date(Date.now() + 60_000);
      const from = new Date(to.getTime() - 86_400_000);
      const result = await getAnalytics({ db }, { userId, businessId, from, to, previousFrom: new Date(from.getTime() - 86_400_000), granularity: "day" });
      expect(result.calls).toEqual({ current: 3, previous: 1 });
      expect(result.averageCallDurationSeconds).toEqual({ current: 70, previous: 60 });
    });
  });

  it("finds a call by the transcript text the call list shows", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      await tx.execute(sql`reset role`);
      const [webCall] = await tx.select({ id: calls.id }).from(calls).where(and(eq(calls.businessId, businessId), eq(calls.transport, "web_voice")));
      await tx.insert(transcripts).values({ businessId, callId: webCall!.id, sequence: 1, speaker: "caller", text: "Do you fix leaky faucets?" });
      await tx.execute(sql`set local role lobbystack_app`);
      const found = await listCalls({ db }, { userId, businessId, search: "faucet" });
      expect(found.calls.map((call) => call.id)).toEqual([webCall!.id]);
      expect(found.pagination.total).toBe(1);
    });
  });

  it("returns the call transport and contact details the call lists label callers with", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      const listed = await listCalls({ db }, { userId, businessId });
      expect(listed.calls.map((call) => ({ transport: call.transport, contactPhone: call.contactPhone, contactEmail: call.contactEmail }))).toEqual([
        { transport: "web_voice", contactPhone: null, contactEmail: null },
        { transport: "voice", contactPhone: "+14155550123", contactEmail: null },
        { transport: "voice", contactPhone: "+14155550100", contactEmail: "marie@example.com" },
      ]);

      await withBusinessTransaction(db, { businessId, userId, actorType: "operator" }, async (appTx) => {
        const recent = await listRecentCalls(appTx, businessId);
        expect(recent[0]).toMatchObject({ transport: "web_voice", contactName: null, contactPhone: null, contactEmail: null });
        expect(recent[2]).toMatchObject({ transport: "voice", contactName: "Marie Tremblay", contactEmail: "marie@example.com" });
      });
    });
  });

  it("returns appointment sources with the contact's phone and email", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId } = await seed(tx);
      await withBusinessTransaction(db, { businessId, userId, actorType: "operator" }, async (appTx) => {
        const expected = { sourceChannel: "web_voice", contactName: null, contactPhone: null, contactEmail: null, serviceName: "Consultation", staffName: "Sam" };
        expect(await listUpcomingAppointments(appTx, businessId, new Date())).toEqual([expect.objectContaining(expected)]);
        expect(await listCurrentAppointments(appTx, businessId, new Date())).toEqual([expect.objectContaining(expected)]);
      });
    });
  });

  it("lists appointments that ended in the last month before the ones still to come", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, ids } = await seed(tx);
      await tx.execute(sql`reset role`);
      const [upcoming] = await tx.select().from(appointments).where(eq(appointments.businessId, businessId));
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      const booking = (id: string, startsAt: Date) => ({ id, businessId, contactId: ids.named, staffId: upcoming!.staffId, serviceId: upcoming!.serviceId, startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000), timezone: "UTC", sourceChannel: "voice" });
      const [recent, old] = [randomUUID(), randomUUID()];
      await tx.insert(appointments).values([booking(recent, daysAgo(2)), booking(old, daysAgo(40))]);
      await tx.execute(sql`set local role lobbystack_app`);
      await withBusinessTransaction(db, { businessId, userId, actorType: "operator" }, async (appTx) => {
        expect((await listCurrentAppointments(appTx, businessId, new Date())).map((row) => row.id)).toEqual([recent, upcoming!.id]);
      });
    });
  });
});

/** A business with an owner; widget calls run as the worker role and dashboard reads as the app role. */
async function seedWidgetBusiness(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  const userId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Website chat contacts test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner" });
  const db = tx as unknown as Database;
  const as = async (role: "lobbystack_worker" | "lobbystack_app") => { await tx.execute(sql.raw(`set local role ${role}`)); };
  const chat = async (visitorId: string, ...bodies: string[]) => {
    await as("lobbystack_worker");
    await registerWidgetVisitor({ db }, { businessId, visitorId });
    const { conversationId } = await getOrCreateWidgetConversation({ db }, { businessId, widgetVisitorId: visitorId });
    for (const body of bodies) await appendMessage({ db }, { businessId, conversationId, body, direction: "inbound", channel: "web_chat" });
    return conversationId;
  };
  const lead = async (visitorId: string, email: string) => {
    await as("lobbystack_worker");
    return (await registerWidgetVisitor({ db }, { businessId, visitorId, name: email, email })).contactId;
  };
  const detail = async (contactId: string) => {
    await as("lobbystack_app");
    return await getContactDetail({ db }, { userId, businessId, contactId });
  };
  const listedMessageCount = async (contactId: string) => {
    await as("lobbystack_app");
    const listed = await listContacts({ db }, { userId, businessId });
    return Number(listed.contacts.find((contact) => contact.id === contactId)?.messageCount);
  };
  const conversationContact = async (conversationId: string) => {
    await tx.execute(sql`reset role`);
    return (await tx.select({ contactId: conversations.contactId }).from(conversations).where(eq(conversations.id, conversationId)))[0]?.contactId ?? null;
  };
  return { db, businessId, userId, as, chat, lead, detail, listedMessageCount, conversationContact };
}

describe.skipIf(!client)("website chat attribution under RLS", () => {
  it("gives a visitor's earlier and later chats to the contact it becomes, counted once", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, chat, lead, detail, listedMessageCount, conversationContact } = await seedWidgetBusiness(tx);
      const visitorId = randomUUID();
      const before = await chat(visitorId, "Do you take walk-ins?", "Around noon?");
      const contactId = (await lead(visitorId, "ana@example.com"))!;
      expect(await conversationContact(before)).toBe(contactId);

      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        await workerTx.update(conversations).set({ status: "closed" }).where(and(eq(conversations.id, before), eq(conversations.businessId, businessId)));
      });
      const after = await chat(visitorId, "Back again");
      expect(after).not.toBe(before);
      expect(await conversationContact(after)).toBe(contactId);

      expect(await listedMessageCount(contactId)).toBe(3);
      const result = await detail(contactId);
      expect(result.activityCounts).toEqual({ calls: 0, messages: 3, appointments: 0, conversations: 2 });
      expect(result.channels).toEqual(["web_chat"]);
    });
  });

  it("keeps a linked visitor's chats with its contact when the browser gives someone else's details", async () => {
    await rollbackTest(async (tx) => {
      const { chat, lead, detail, conversationContact } = await seedWidgetBusiness(tx);
      const visitorId = randomUUID();
      const conversationId = await chat(visitorId, "I'm Ana");
      const ana = (await lead(visitorId, "ana@example.com"))!;
      expect(await lead(visitorId, "ben@example.com")).toBe(ana);
      expect(await conversationContact(conversationId)).toBe(ana);
      expect((await detail(ana)).activityCounts.messages).toBe(1);
    });
  });

  it("refuses to delete a contact while its widget visitor has chats", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, as, chat, lead } = await seedWidgetBusiness(tx);
      const visitorId = randomUUID();
      await chat(visitorId, "I'm Ana");
      const ana = (await lead(visitorId, "ana@example.com"))!;
      await as("lobbystack_app");
      await expect(deleteContact({ db }, { userId, businessId, contactId: ana })).rejects.toMatchObject({ status: 409 });

      // A chat that never got its contact still blocks the deletion.
      await tx.execute(sql`reset role`);
      await tx.update(conversations).set({ contactId: null }).where(eq(conversations.widgetVisitorId, visitorId));
      await as("lobbystack_app");
      await expect(deleteContact({ db }, { userId, businessId, contactId: ana })).rejects.toMatchObject({ status: 409 });
    });
  });

  it("never hands a deleted contact's chats to the next person on the same browser", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, as, chat, lead, detail, listedMessageCount, conversationContact } = await seedWidgetBusiness(tx);
      const visitorId = randomUUID();
      // Ana gives her details before chatting, so the dashboard can delete her.
      await as("lobbystack_worker");
      await registerWidgetVisitor({ db }, { businessId, visitorId });
      const ana = (await lead(visitorId, "ana@example.com"))!;
      await as("lobbystack_app");
      expect(await deleteContact({ db }, { userId, businessId, contactId: ana })).toBe(true);

      // Ana's chat from before this change was never attributed and outlived her
      // contact, which is what the backfill leaves behind for deleted contacts.
      await tx.execute(sql`reset role`);
      const [visitor] = await tx.select({ contactId: widgetVisitors.contactId, contactLinkedAt: widgetVisitors.contactLinkedAt }).from(widgetVisitors).where(eq(widgetVisitors.id, visitorId));
      expect(visitor?.contactId).toBeNull();
      expect(visitor?.contactLinkedAt).toBeInstanceOf(Date);
      const anasChat = randomUUID();
      await tx.insert(conversations).values({ id: anasChat, businessId, widgetVisitorId: visitorId, channel: "web_chat", status: "closed", createdAt: new Date(Date.now() - 2 * 3_600_000) });
      await tx.insert(messages).values({ businessId, conversationId: anasChat, channel: "web_chat", direction: "inbound", body: "Ana's private question" });
      // Requests run in their own transactions, so the link predates the next chat.
      await tx.update(widgetVisitors).set({ contactLinkedAt: new Date(Date.now() - 3_600_000) }).where(eq(widgetVisitors.id, visitorId));

      const bensChat = await chat(visitorId, "Hi, Ben here");
      const ben = (await lead(visitorId, "ben@example.com"))!;
      expect(ben).not.toBe(ana);
      expect(await conversationContact(anasChat)).toBeNull();
      expect(await conversationContact(bensChat)).toBe(ben);
      const result = await detail(ben);
      expect(result.messages.map((message) => message.body)).toEqual(["Hi, Ben here"]);
      expect(result.activityCounts).toMatchObject({ messages: 1, conversations: 1 });
      expect(await listedMessageCount(ben)).toBe(1);
    });
  });

  it("stamps link times without assigning existing chats, and can run twice", async () => {
    await rollbackTest(async (tx) => {
      const [role] = (await tx.execute<{ bypass: boolean }>(sql`select rolsuper or rolbypassrls as bypass from pg_roles where rolname = current_user`)).rows;
      if (!role?.bypass) return; // The migration skips its backfill for roles under RLS.
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Backfill test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      const [ana, other] = [randomUUID(), randomUUID()];
      await tx.insert(contacts).values([{ id: ana, businessId, email: "ana@example.com" }, { id: other, businessId, email: "other@example.com" }]);
      const [linked, deletedContact, anonymous] = [randomUUID(), randomUUID(), randomUUID()];
      await tx.insert(widgetVisitors).values([
        { id: linked, businessId, contactId: ana, email: "ana@example.com" },
        { id: deletedContact, businessId, email: "gone@example.com" },
        { id: anonymous, businessId },
      ]);
      const [unassigned, assigned, orphan, anonymousChat] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await tx.insert(conversations).values([
        { id: unassigned, businessId, widgetVisitorId: linked, channel: "web_chat" },
        { id: assigned, businessId, contactId: other, widgetVisitorId: linked, channel: "web_chat" },
        { id: orphan, businessId, widgetVisitorId: deletedContact, channel: "web_chat" },
        { id: anonymousChat, businessId, widgetVisitorId: anonymous, channel: "web_chat" },
      ]);
      const migration = await readFile(new URL("../../../db/migrations/0073_widget_chat_contacts.sql", import.meta.url), "utf8");
      await tx.execute(sql.raw(migration));
      await tx.execute(sql.raw(migration));

      const chats = new Map((await tx.select({ id: conversations.id, contactId: conversations.contactId }).from(conversations).where(eq(conversations.businessId, businessId))).map((row) => [row.id, row.contactId]));
      expect(Object.fromEntries([unassigned, assigned, orphan, anonymousChat].map((id) => [id, chats.get(id)]))).toEqual({ [unassigned]: null, [assigned]: other, [orphan]: null, [anonymousChat]: null });
      const visitors = new Map((await tx.select({ id: widgetVisitors.id, contactLinkedAt: widgetVisitors.contactLinkedAt }).from(widgetVisitors).where(eq(widgetVisitors.businessId, businessId))).map((row) => [row.id, row.contactLinkedAt]));
      expect(visitors.get(linked)).toBeInstanceOf(Date);
      expect(visitors.get(deletedContact)).toBeInstanceOf(Date);
      expect(visitors.get(anonymous)).toBeNull();
    });
  });
});

describe.skipIf(!client)("phone card on Home", () => {
  it("lists each number callers can dial with its agent and who answers first, and waits for a call to one", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Phone lines test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      const settings = { businessId, greeting: "Hello", tone: "warm", summary: "", bookingPolicy: "Book", transferMode: "on_request" };
      const [frontDesk] = await tx.insert(agents).values({ ...settings, name: "Front desk", isDefault: true }).returning({ id: agents.id, name: agents.name });
      const [evening] = await tx.insert(agents).values({ ...settings, name: "Evening", staffFirstMode: "business_hours" }).returning({ id: agents.id });
      const number = (e164: string, minutesAgo: number, extra: Partial<typeof phoneNumbers.$inferInsert> = {}) => ({ businessId, agentId: frontDesk!.id, e164, status: "active", voiceEnabled: true, smsEnabled: true, createdAt: new Date(Date.now() - minutesAgo * 60_000), ...extra });
      const suffix = String(Math.floor(Math.random() * 1_000)).padStart(3, "0");
      await tx.insert(phoneNumbers).values([
        // The default agent answers a number with no agent of its own.
        number(`+1416555${suffix}1`, 30),
        number(`+1416555${suffix}2`, 20, { agentId: evening!.id }),
        number(`+1416555${suffix}3`, 10, { status: "reclaimed" }),
        number(`+1416555${suffix}4`, 9, { reclaimScheduledAt: new Date() }),
        number(`+1416555${suffix}5`, 8, { voiceEnabled: false }),
      ]);

      expect(await listPhoneLines(tx, businessId)).toEqual([
        { e164: `+1416555${suffix}1`, agentId: frontDesk!.id, agentName: frontDesk!.name, staffFirstMode: "never" },
        { e164: `+1416555${suffix}2`, agentId: evening!.id, agentName: "Evening", staffFirstMode: "business_hours" },
      ]);

      // The operator's test call, a website call and a demo's call aren't calls to the number.
      await tx.insert(calls).values({ businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "web_voice", widgetId: DASHBOARD_TEST_CALL_WIDGET_ID, status: "completed", startedAt: new Date() });
      await tx.insert(calls).values({ businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "web_voice", widgetId: WIDGET_VOICE_ID, status: "completed", startedAt: new Date() });
      await tx.insert(calls).values({ businessId, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "webrtc", status: "completed", startedAt: new Date() });
      expect(await hasPhoneCall(tx, businessId)).toBe(false);
      await tx.insert(calls).values({ businessId, providerCallId: randomUUID(), transport: "voice", status: "completed", startedAt: new Date() });
      expect(await hasPhoneCall(tx, businessId)).toBe(true);
    });
  });
});
