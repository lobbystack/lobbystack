import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { afterAll, describe, expect, it } from "vitest";
import { appointments, businesses, calendarConnections, calls, contacts, conversations, createDatabaseClient, notifications, outboxMessages, services, staff, users, webCallPhoneChecks, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { bookForCaller, findOpenings } from "./agentActions";
import { disconnectCalendarInTransaction } from "./calendar";
import { saveLinkedServiceSlots, syncCalendarEventTypes, type ImportedEventType } from "./calendarEventTypes";
import { updateServiceInTransaction } from "./catalog";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Calendar event type integration tests require a dedicated local test database.");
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

const timezone = "America/Toronto";

/** A business with the staff that stands for it, an employee, a Cal.com connection, and a service its owner made. */
async function seed(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  const userId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Calendar test", timezone, businessType: "test", currency: "CAD", telemetryEnabled: false });
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  const [desk] = await tx.insert(staff).values({ businessId, name: "Front desk", timezone }).returning();
  await tx.insert(staff).values({ businessId, name: "Ana", timezone, isEmployee: true });
  const [connection] = await tx.insert(calendarConnections).values({ businessId, ownerUserId: userId, provider: "calcom", externalAccountId: "owner@example.invalid", status: "connected", lastSyncedAt: new Date() }).returning();
  const [haircut] = await tx.insert(services).values({ businessId, name: "  haircut ", slug: "haircut", durationMinutes: 30, priceMinor: 3000 }).returning();
  await tx.execute(sql`set local role lobbystack_worker`);
  return { businessId, connectionId: connection!.id, haircutId: haircut!.id, deskId: desk!.id, db: tx as unknown as Database };
}

const eventTypes = [
  { id: "42", title: "Haircut", lengthInMinutes: 45, description: "A wash and a cut.", price: { amountMinor: 4500, currency: "CAD" }, videoOnly: false },
  { id: "43", title: "Product demo", lengthInMinutes: 30, description: null, price: { amountMinor: 1000, currency: "USD" }, videoOnly: true },
];

describe.skipIf(!client)("calendar event types as services", () => {
  it("links a service with the same name, creates the others, keeps them in sync, and unlinks one whose event type is gone", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, haircutId, db } = await seed(tx);
      const first = await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes });
      expect(first.changed).toBe(true);
      await tx.execute(sql`reset role`);
      const rows = async () => (await tx.select({ id: services.id, name: services.name, durationMinutes: services.durationMinutes, description: services.description, priceMinor: services.priceMinor, active: services.active, syncSource: services.syncSource, eventTypeId: services.calendarEventTypeId, meetingLink: services.meetingLink }).from(services).where(eq(services.businessId, businessId))).sort((left, right) => left.name.localeCompare(right.name));
      const linked = await rows();
      expect(linked).toEqual([
        // The owner's "haircut" links, and the event type's fields replace its own.
        { id: haircutId, name: "Haircut", durationMinutes: 45, description: "A wash and a cut.", priceMinor: 4500, active: true, syncSource: "calendar", eventTypeId: "42", meetingLink: false },
        // A price in another currency than the business's is left out.
        { id: expect.any(String), name: "Product demo", durationMinutes: 30, description: null, priceMinor: null, active: true, syncSource: "calendar", eventTypeId: "43", meetingLink: true },
      ]);
      expect(first.linked).toEqual([{ serviceId: haircutId, eventTypeId: "42" }, { serviceId: linked[1]!.id, eventTypeId: "43" }]);
      expect(await tx.select({ id: outboxMessages.id }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "snapshot.refresh")))).not.toHaveLength(0);

      // A rename in Cal.com shows up after one sync, and nothing changes when nothing did.
      await tx.execute(sql`set local role lobbystack_worker`);
      const renamed = [{ ...eventTypes[0]!, title: "Haircut and style" }, eventTypes[1]!];
      expect((await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes: renamed })).changed).toBe(true);
      expect((await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes: renamed })).changed).toBe(false);
      await tx.execute(sql`reset role`);
      expect((await rows())[0]).toMatchObject({ id: haircutId, name: "Haircut and style" });

      // The demo's event type is gone: its service is unlinked and off.
      await tx.execute(sql`set local role lobbystack_worker`);
      await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes: [renamed[0]!] });
      await tx.execute(sql`reset role`);
      expect((await rows())[1]).toMatchObject({ name: "Product demo", active: false, syncSource: "manual", eventTypeId: null, meetingLink: false });

      // Disconnecting the calendar hands the haircut back to LobbyStack's own availability, still on.
      await tx.execute(sql`set local role lobbystack_worker`);
      await tx.execute(sql`select set_config('app.business_id', ${businessId}, true), set_config('app.actor_type', 'worker', true)`);
      await disconnectCalendarInTransaction(tx, { businessId, connectionId });
      await tx.execute(sql`reset role`);
      expect((await rows())[0]).toMatchObject({ id: haircutId, active: true, syncSource: "manual", eventTypeId: null });
    });
  });

  describe("on and off", () => {
    const chat = { id: "50", title: "Quick chat", lengthInMinutes: 15, description: null, price: null, videoOnly: true };
    const setup = async (tx: DatabaseTransaction) => {
      const seeded = await seed(tx);
      const sync = async (types: ImportedEventType[]) => {
        await tx.execute(sql`set local role lobbystack_worker`);
        const result = await syncCalendarEventTypes({ db: seeded.db }, { businessId: seeded.businessId, connectionId: seeded.connectionId, eventTypes: types });
        await tx.execute(sql`reset role`);
        return result;
      };
      const chatRow = async () => (await tx.select({ id: services.id, active: services.active, calendarTurnedOff: services.calendarTurnedOff, eventTypeId: services.calendarEventTypeId }).from(services).where(and(eq(services.businessId, seeded.businessId), eq(services.name, "Quick chat"))))[0];
      const owner = async (patch: { active?: boolean; priceMinor?: number }) => { await updateServiceInTransaction(tx, { businessId: seeded.businessId, serviceId: (await chatRow())!.id, ...patch }); };
      return { ...seeded, sync, chatRow, owner };
    };

    it("keeps a linked service the owner turned off off, through syncs and an edit of its price", async () => {
      await rollbackTest(async (tx) => {
        const { sync, chatRow, owner } = await setup(tx);
        await sync([chat]);
        await owner({ active: false });
        expect((await sync([chat])).changed).toBe(false);
        await owner({ active: false, priceMinor: 2000 });
        await sync([{ ...chat, title: "Quick chat", lengthInMinutes: 20 }]);
        expect(await chatRow()).toMatchObject({ active: false, calendarTurnedOff: false, eventTypeId: "50" });
      });
    });

    it("turns a service off while its event type is hidden, and back on when it shows again", async () => {
      await rollbackTest(async (tx) => {
        const { sync, chatRow } = await setup(tx);
        await sync([chat]);
        expect((await sync([{ ...chat, hidden: true }])).linked).toEqual([]);
        expect(await chatRow()).toMatchObject({ active: false, calendarTurnedOff: true, eventTypeId: "50" });
        await sync([chat]);
        expect(await chatRow()).toMatchObject({ active: true, calendarTurnedOff: false });
      });
    });

    it("leaves a service the owner turned off off when its hidden event type shows again", async () => {
      await rollbackTest(async (tx) => {
        const { sync, chatRow, owner } = await setup(tx);
        await sync([chat]);
        await owner({ active: false });
        await sync([{ ...chat, hidden: true }]);
        await sync([chat]);
        expect(await chatRow()).toMatchObject({ active: false, calendarTurnedOff: false });
      });
    });

    it("turns back on a service whose event type came back after it was removed, only if the calendar turned it off", async () => {
      await rollbackTest(async (tx) => {
        const { sync, chatRow, owner } = await setup(tx);
        await sync([chat]);
        await sync([]);
        expect(await chatRow()).toMatchObject({ active: false, calendarTurnedOff: true, eventTypeId: null });
        await sync([{ ...chat, id: "51" }]);
        expect(await chatRow()).toMatchObject({ active: true, calendarTurnedOff: false, eventTypeId: "51" });

        await owner({ active: false });
        await sync([]);
        await sync([{ ...chat, id: "52" }]);
        expect(await chatRow()).toMatchObject({ active: false, eventTypeId: "52" });
      });
    });

    it("hands the switch back to the owner once they turn on a service the calendar turned off", async () => {
      await rollbackTest(async (tx) => {
        const { sync, chatRow, owner } = await setup(tx);
        await sync([chat]);
        await sync([{ ...chat, hidden: true }]);
        await owner({ active: true });
        expect(await chatRow()).toMatchObject({ active: true, calendarTurnedOff: false });
      });
    });

    it("brings in no service for an event type that's hidden, and links none with its name", async () => {
      await rollbackTest(async (tx) => {
        const { businessId, haircutId, sync } = await setup(tx);
        const { linked } = await sync([{ ...chat, hidden: true }, { ...eventTypes[0]!, hidden: true }]);
        expect(linked).toEqual([]);
        const rows = await tx.select({ id: services.id, syncSource: services.syncSource, active: services.active }).from(services).where(eq(services.businessId, businessId));
        expect(rows).toEqual([{ id: haircutId, syncSource: "manual", active: true }]);
      });
    });
  });

  it("offers only the event type's slots, books one with only an email, and then stops offering it", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, deskId, db } = await seed(tx);
      const { linked } = await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes: [eventTypes[1]!] });
      const demo = linked[0]!.serviceId;
      const day = DateTime.now().setZone(timezone).plus({ days: 3 }).startOf("day");
      const slots = [day.set({ hour: 10 }), day.set({ hour: 10, minute: 30 }), day.set({ hour: 15 })].map((time) => time.toUTC().toISO()!);
      const date = day.toISODate()!;

      // Not synced yet: nothing can be offered.
      expect(await findOpenings({ db }, { businessId, serviceName: "Product demo", date })).toMatchObject({ ok: true, openings: [], reason: "calendar_not_synced" });

      await saveLinkedServiceSlots({ db }, { businessId, slots: [{ serviceId: demo, starts: slots }], syncedAt: new Date() });
      const offered = await findOpenings({ db }, { businessId, serviceName: "Product demo", date, preferredHour24: 15, limit: 2 });
      expect(offered).toMatchObject({ ok: true, openings: [slots[1], slots[2]].map((slot) => ({ startsAt: new Date(slot!).toISOString() })), moreOpenings: 1 });
      // The business has no opening hours, which a linked service doesn't need.
      expect(await findOpenings({ db }, { businessId, serviceName: "Product demo", date: day.plus({ days: 1 }).toISODate()! })).toMatchObject({ ok: true, openings: [] });

      // A time the calendar doesn't offer can't be booked.
      expect(await bookForCaller({ db }, { businessId, service: { name: "Product demo" }, startsAt: day.set({ hour: 11 }).toISO()!, timezone, contactEmail: "ada@example.com", contactName: "Ada", channel: "web_voice" })).toEqual({ ok: false, reason: "taken" });

      const booked = await bookForCaller({ db }, { businessId, service: { name: "Product demo" }, startsAt: slots[0]!, timezone, contactEmail: "ada@example.com", contactName: "Ada", channel: "web_voice" });
      expect(booked).toMatchObject({ ok: true, serviceName: "Product demo" });
      expect(booked).not.toHaveProperty("employeeName");
      await tx.execute(sql`reset role`);
      const [appointment] = await tx.select({ id: appointments.id, staffId: appointments.staffId, endsAt: appointments.endsAt, contactId: appointments.contactId }).from(appointments).where(eq(appointments.businessId, businessId));
      expect(appointment!.staffId).toBe(deskId);
      expect(appointment!.endsAt.toISOString()).toBe(new Date(Date.parse(slots[0]!) + 30 * 60_000).toISOString());
      expect((await tx.select({ email: contacts.email, phone: contacts.phone, name: contacts.name }).from(contacts).where(eq(contacts.id, appointment!.contactId)))[0]).toEqual({ email: "ada@example.com", phone: null, name: "Ada" });
      // The calendar emails the confirmation, so no text is queued for someone with no phone.
      expect(await tx.select({ id: notifications.id }).from(notifications).where(eq(notifications.relatedId, appointment!.id))).toEqual([]);
      expect(await tx.select({ topic: outboxMessages.topic }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.aggregateId, appointment!.id), eq(outboxMessages.topic, "calendar.syncAppointment")))).toHaveLength(1);

      // The booked slot isn't offered again before the next sync, and a second caller with the same email reuses the contact.
      await tx.execute(sql`set local role lobbystack_worker`);
      const left = await findOpenings({ db }, { businessId, serviceName: "Product demo", date });
      expect(left.ok && left.openings.map((opening) => opening.startsAt)).toEqual([slots[1], slots[2]].map((slot) => new Date(slot!).toISOString()));
      expect(await bookForCaller({ db }, { businessId, service: { name: "Product demo" }, startsAt: slots[0]!, timezone, contactEmail: "ADA@example.com", channel: "web_chat" })).toEqual({ ok: false, reason: "taken" });
      expect(await bookForCaller({ db }, { businessId, service: { name: "Product demo" }, startsAt: slots[2]!, timezone, contactEmail: "ADA@example.com", channel: "web_chat" })).toMatchObject({ ok: true });
      await tx.execute(sql`reset role`);
      expect(await tx.select({ id: contacts.id }).from(contacts).where(eq(contacts.businessId, businessId))).toHaveLength(1);

      // Slots older than a sync's worth stop bookings, as stale busy time does.
      await tx.update(services).set({ calendarSlotsSyncedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(services.id, demo));
      await tx.execute(sql`set local role lobbystack_worker`);
      expect(await findOpenings({ db }, { businessId, serviceName: "Product demo", date })).toMatchObject({ openings: [], reason: "calendar_not_synced" });
    });
  });
  // The link check needs both the event type and the connection; nothing may set the connection null under it.
  it("deletes a business whose services are linked to its calendar", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, db } = await seed(tx);
      await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes });
      await tx.execute(sql`reset role`);
      await tx.delete(businesses).where(eq(businesses.id, businessId));
      expect(await tx.select({ id: services.id }).from(services).where(eq(services.businessId, businessId))).toEqual([]);
      expect(await tx.select({ id: calendarConnections.id }).from(calendarConnections).where(eq(calendarConnections.id, connectionId))).toEqual([]);
    });
  });

  it("unlinks a calendar's services when it disconnects, so its connection can go", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, db } = await seed(tx);
      await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes });
      await disconnectCalendarInTransaction(tx, { businessId, connectionId });
      await tx.execute(sql`reset role`);
      expect(await tx.select({ syncSource: services.syncSource, connectionId: services.calendarConnectionId }).from(services).where(eq(services.businessId, businessId))).toEqual([{ syncSource: "manual", connectionId: null }, { syncSource: "manual", connectionId: null }]);
      await tx.delete(calendarConnections).where(eq(calendarConnections.id, connectionId));
      expect(await tx.select({ id: services.id }).from(services).where(eq(services.businessId, businessId))).toHaveLength(2);
    });
  });

  it("refuses to delete a connection that services still follow", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, db } = await seed(tx);
      await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes });
      await tx.execute(sql`reset role`);
      await expect(tx.transaction(async (inner) => { await inner.delete(calendarConnections).where(eq(calendarConnections.id, connectionId)); })).rejects.toThrow();
      expect(await tx.select({ syncSource: services.syncSource }).from(services).where(eq(services.businessId, businessId))).toEqual([{ syncSource: "calendar" }, { syncSource: "calendar" }]);
    });
  });
  // A website caller's yes to texts counts only for a number they confirmed by reading back its code.
  it("records a website caller's yes to texts only for a number they confirmed", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, connectionId, db } = await seed(tx);
      const { linked } = await syncCalendarEventTypes({ db }, { businessId, connectionId, eventTypes: [eventTypes[1]!] });
      const day = DateTime.now().setZone(timezone).plus({ days: 3 }).startOf("day");
      const slots = [day.set({ hour: 10 }), day.set({ hour: 11 })].map((time) => time.toUTC().toISO()!);
      await saveLinkedServiceSlots({ db }, { businessId, slots: [{ serviceId: linked[0]!.serviceId, starts: slots }], syncedAt: new Date() });
      await tx.execute(sql`reset role`);
      const webCall = async () => {
        // A browser caller starts as a contact with no phone, as a real website call does.
        const [visitor] = await tx.insert(contacts).values({ businessId, name: "Website visitor" }).returning({ id: contacts.id });
        const [conversation] = await tx.insert(conversations).values({ businessId, channel: "web_voice", contactId: visitor!.id }).returning({ id: conversations.id });
        return (await tx.insert(calls).values({ businessId, conversationId: conversation!.id, contactId: visitor!.id, providerCallId: randomUUID(), transport: "web_voice", startedAt: new Date() }).returning({ id: calls.id }))[0]!.id;
      };
      const status = async (phone: string) => (await tx.select({ status: contacts.smsConsentStatus }).from(contacts).where(and(eq(contacts.businessId, businessId), eq(contacts.phone, phone))))[0]?.status;
      const book = async (callId: string, startsAt: string, contactPhone: string) => {
        await tx.execute(sql`set local role lobbystack_worker`);
        const result = await bookForCaller({ db }, { businessId, service: { name: "Product demo" }, startsAt, timezone, contactEmail: `${contactPhone.slice(-4)}@example.com`, contactPhone, contactName: "Ada", channel: "web_voice", callId, smsConsent: "agreed" });
        await tx.execute(sql`reset role`);
        return result;
      };

      expect(await book(await webCall(), slots[0]!, "+14165550123")).toMatchObject({ ok: true });
      expect(await status("+14165550123")).not.toBe("subscribed");

      const confirmed = await webCall();
      await tx.insert(webCallPhoneChecks).values({ businessId, callId: confirmed, phoneE164: "+14165550188", status: "verified", verifiedAt: new Date() });
      expect(await book(confirmed, slots[1]!, "+14165550188")).toMatchObject({ ok: true });
      expect(await status("+14165550188")).toBe("subscribed");
    });
  });
});
