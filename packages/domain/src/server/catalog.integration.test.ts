import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { appointments, businessMemberships, businesses, contacts, createDatabaseClient, outboxMessages, services, staff, staffServiceAssignments, users, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { assignStaffToService, createService, deleteService, listCatalog, updateService } from "./catalog";
import { bookForCaller, findOpenings } from "./agentActions";
import { listEmployees } from "./employees";
import { bookAppointmentForOperator, findBookingOpenings } from "./operatorBookings";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Catalog integration tests require a dedicated local test database.");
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

/** A business owner with one service that a past appointment still references. */
async function seed(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  const userId = randomUUID();
  const staffId = randomUUID();
  const contactId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Catalog test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner" });
  await tx.insert(staff).values({ id: staffId, businessId, name: "Sam", timezone: "UTC" });
  await tx.insert(contacts).values({ id: contactId, businessId, name: "Ana" });
  const db = tx as unknown as Database;
  const serviceId = await createService({ db }, { userId, businessId, name: "Drain cleaning", slug: "drain-cleaning", durationMinutes: 30 });
  await assignStaffToService({ db }, { userId, businessId, staffId, serviceId });
  const startsAt = new Date(Date.now() - 86_400_000);
  const [appointment] = await tx.insert(appointments).values({ businessId, contactId, staffId, serviceId, startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000), timezone: "UTC", sourceChannel: "voice" }).returning({ id: appointments.id });
  return { db, businessId, userId, staffId, serviceId, appointmentId: appointment!.id };
}

describe.skipIf(!client)("service deletion under operator RLS", () => {
  it("removes the service from the catalog and keeps appointment history", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, staffId, serviceId, appointmentId } = await seed(tx);
      await deleteService({ db }, { userId, businessId, serviceId });

      const catalog = await listCatalog({ db }, { userId, businessId });
      expect(catalog.services.map((service) => service.id)).not.toContain(serviceId);
      expect(catalog.servicesPagination.total).toBe(0);

      const [row] = await tx.select({ active: services.active, deletedAt: services.deletedAt }).from(services).where(eq(services.id, serviceId));
      expect(row).toMatchObject({ active: false, deletedAt: expect.any(Date) });
      const [appointment] = await tx.select({ serviceId: appointments.serviceId }).from(appointments).where(eq(appointments.id, appointmentId));
      expect(appointment?.serviceId).toBe(serviceId);
      expect(await tx.select().from(staffServiceAssignments).where(eq(staffServiceAssignments.serviceId, serviceId))).toEqual([]);

      await expect(updateService({ db }, { userId, businessId, serviceId, active: true })).rejects.toMatchObject({ status: 404 });
      await expect(deleteService({ db }, { userId, businessId, serviceId })).rejects.toMatchObject({ status: 404 });
      await expect(assignStaffToService({ db }, { userId, businessId, staffId, serviceId })).rejects.toMatchObject({ status: 404 });
    });
  });

  it("changes a service's fields and refreshes the agent snapshot", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, serviceId } = await seed(tx);
      await updateService({ db }, { userId, businessId, serviceId, name: "Drain jetting", durationMinutes: 45, description: "High pressure." });
      const [row] = await tx.select({ name: services.name, durationMinutes: services.durationMinutes, description: services.description }).from(services).where(eq(services.id, serviceId));
      expect(row).toEqual({ name: "Drain jetting", durationMinutes: 45, description: "High pressure." });
      const refreshes = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.topic, "snapshot.refresh"), eq(outboxMessages.aggregateId, serviceId)));
      expect(refreshes).toContainEqual({ payload: expect.objectContaining({ reason: "service_updated" }) });
    });
  });

  it("frees the slug for a new service with the same name", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, serviceId } = await seed(tx);
      await deleteService({ db }, { userId, businessId, serviceId });
      const replacementId = await createService({ db }, { userId, businessId, name: "Drain cleaning", slug: "drain-cleaning", durationMinutes: 45 });
      const catalog = await listCatalog({ db }, { userId, businessId });
      expect(catalog.services.map((service) => service.id)).toEqual([replacementId]);
    });
  });

  it("enforces bookable constraints in PostgreSQL and keeps price-only items out of booking lookups", async () => {
    await rollbackTest(async (tx) => {
      const { db, businessId, userId, staffId, serviceId } = await seed(tx);
      const feeId = await createService({ db }, { userId, businessId, name: "Diagnostic fee", slug: "diagnostic-fee", bookable: false, priceType: "fixed", priceMinor: 8_500 });
      const [feeRow] = await tx.select({ bookable: services.bookable, durationMinutes: services.durationMinutes }).from(services).where(eq(services.id, feeId));
      expect(feeRow).toEqual({ bookable: false, durationMinutes: null });

      // Price-only items cannot be assigned to staff, booked, or offered for openings.
      await expect(assignStaffToService({ db }, { userId, businessId, staffId, serviceId: feeId })).rejects.toMatchObject({ status: 400, code: "service_not_bookable" });
      expect((await listEmployees({ db }, { userId, businessId })).services.map((service) => service.id)).not.toContain(feeId);
      expect(await findOpenings({ db }, { businessId, serviceName: "Diagnostic fee", date: "2027-06-15" })).toEqual({ ok: false, reason: "unknown_service" });
      expect(await bookForCaller({ db }, { businessId, service: { id: feeId }, startsAt: "2027-06-15T14:00:00.000Z", timezone: "UTC", contactPhone: "+14165550199", contactName: "Sam", channel: "voice" })).toEqual({ ok: false, reason: "unknown_service" });
      await expect(findBookingOpenings({ db }, { userId, businessId, serviceId: feeId, date: "2027-06-15" })).rejects.toMatchObject({ status: 409, code: "service_unavailable" });
      await expect(bookAppointmentForOperator({ db }, { userId, businessId, serviceId: feeId, startsAt: "2027-06-15T14:00:00.000Z", contact: { name: "Sam", phone: "+14165550199" } })).rejects.toMatchObject({ status: 409, code: "service_unavailable" });

      // Switching a bookable service to price-only clears duration and employee assignments.
      await updateService({ db }, { userId, businessId, serviceId, bookable: false });
      const [flipped] = await tx.select({ bookable: services.bookable, durationMinutes: services.durationMinutes }).from(services).where(eq(services.id, serviceId));
      expect(flipped).toEqual({ bookable: false, durationMinutes: null });
      expect(await tx.select().from(staffServiceAssignments).where(eq(staffServiceAssignments.serviceId, serviceId))).toEqual([]);

      // Database check constraints reject bookable without duration and calendar-synced price-only rows.
      const constraintOf = async (run: (savepoint: DatabaseTransaction) => Promise<unknown>) =>
        await tx.transaction(async (savepoint) => {
          await run(savepoint);
        }).then(() => null, (error: { constraint?: string; cause?: { constraint?: string } }) => error.cause?.constraint ?? error.constraint ?? "unknown");
      await expect(constraintOf((savepoint) => savepoint.insert(services).values({ businessId, name: "Broken bookable", slug: "broken-bookable", bookable: true, durationMinutes: null }))).resolves.toBe("services_bookable_duration_check");
      await expect(constraintOf((savepoint) => savepoint.insert(services).values({ businessId, name: "Broken calendar", slug: "broken-calendar", bookable: false, durationMinutes: null, syncSource: "calendar" }))).resolves.toBe("services_calendar_bookable_check");
    });
  });
});
