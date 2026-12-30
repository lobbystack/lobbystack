import { and, asc, count, eq, ilike, inArray, isNull, sql } from "drizzle-orm";

import { enqueueOutbox, inOrder, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { agentRules, agents, businesses, businessHours, calendarConnections, closures, defaultAgentIdOf, defaultAgentOf, phoneNumbers, services, staff, staffServiceAssignments } from "@lobbystack/db";
import { calendarProviderLabel } from "@lobbystack/providers/calendar";

import { requireBusinessAdmin, requireBusinessMembership } from "../authz";
import { isDiscountPercent, servicePriceTypes, type ServicePriceType } from "@lobbystack/shared";
import { normalizeClosures, normalizeHoursWindows, sameHoursWindows } from "../hours";
import { writeBusinessHoursInTransaction } from "./businessHours";
import type { DomainContext } from "./context";

export async function listCatalog(
  context: DomainContext,
  input: { userId: string; businessId: string; search?: string; limit?: number; offset?: number },
) {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const [staffRows, serviceRows, hoursRows, closureRows, numberRows, profileRows, ruleRows] = await inOrder([
      () => tx.select().from(staff).where(eq(staff.businessId, input.businessId)).orderBy(asc(staff.name)),
      () => tx.select().from(services).where(and(eq(services.businessId, input.businessId), isNull(services.deletedAt), ...(input.search?.trim() ? [ilike(services.name, `%${input.search.trim()}%`)] : []))).orderBy(asc(services.name)).limit(Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 100) + 1).offset(Math.max(Math.trunc(input.offset ?? 0), 0)),
      () => tx.select().from(businessHours).where(and(eq(businessHours.businessId, input.businessId), isNull(businessHours.staffId))).orderBy(asc(businessHours.dayOfWeek), asc(businessHours.openMinutes)),
      () => tx.select().from(closures).where(and(eq(closures.businessId, input.businessId), isNull(closures.staffId))).orderBy(asc(closures.startsAt)),
      () => tx.select().from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"))).orderBy(asc(phoneNumbers.e164)),
      () => tx.select().from(agents).where(defaultAgentOf(input.businessId)).limit(1),
      // The default agent's profile and rules, which the catalog shows.
      () => tx.select().from(agentRules).where(and(eq(agentRules.businessId, input.businessId), eq(agentRules.agentId, defaultAgentIdOf(input.businessId)))).orderBy(asc(agentRules.sortOrder), asc(agentRules.createdAt), asc(agentRules.id)),
    ]);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 100);
    const offset = Math.max(Math.trunc(input.offset ?? 0), 0);
    const [total] = await tx.select({ count: count() }).from(services).where(and(eq(services.businessId, input.businessId), isNull(services.deletedAt), ...(input.search?.trim() ? [ilike(services.name, `%${input.search.trim()}%`)] : [])));
    const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    const page = serviceRows.slice(0, limit);
    const serviceIds = page.map((service) => service.id);
    const assignments = serviceIds.length ? await tx.select({ serviceId: staffServiceAssignments.serviceId, staffId: staffServiceAssignments.staffId }).from(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), inArray(staffServiceAssignments.serviceId, serviceIds))) : [];
    // A linked service shows its synced fields read-only, under the calendar's name.
    const connectionIds = [...new Set(page.flatMap((service) => service.calendarConnectionId ? [service.calendarConnectionId] : []))];
    const providers = new Map((connectionIds.length ? await tx.select({ id: calendarConnections.id, provider: calendarConnections.provider }).from(calendarConnections).where(and(eq(calendarConnections.businessId, input.businessId), inArray(calendarConnections.id, connectionIds))) : []).map((row) => [row.id, calendarProviderLabel(row.provider)]));
    return { currency: business?.currency ?? "USD", staff: staffRows, services: page.map(({ calendarSlots: _slots, ...service }) => ({ ...service, calendarProvider: service.syncSource === "calendar" && service.calendarConnectionId ? providers.get(service.calendarConnectionId) ?? null : null, assignedStaffIds: assignments.filter((assignment) => assignment.serviceId === service.id).map((assignment) => assignment.staffId) })), servicesPagination: { limit, offset, total: Number(total?.count ?? 0), hasNext: serviceRows.length > limit }, hours: hoursRows, closures: closureRows, phoneNumbers: numberRows, receptionistProfile: profileRows[0] ?? null, rules: ruleRows };
  });
}

/**
 * The rules a service's fields follow, on create and on update: a name and a
 * slug of up to 160 characters, a whole number of minutes up to a day, a
 * description of up to 2,000 characters, and a price: its type, and amounts
 * that are whole, non-negative numbers of the currency's smallest unit (null
 * clears them). A range's upper bound must be above its lower one. Fields left
 * out aren't checked.
 */
function assertServiceFields(input: { name?: string | undefined; slug?: string | undefined; bookable?: boolean | undefined; durationMinutes?: number | null | undefined; description?: string | null | undefined; active?: boolean | undefined; priceType?: ServicePriceType | undefined; priceMinor?: number | null | undefined; priceMaxMinor?: number | null | undefined; discountPercent?: number | undefined }): void {
  const invalid = (field: string) => Object.assign(new Error(`${field} is invalid.`), { status: 400 });
  const text = (value: unknown, maxLength: number) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
  const amount = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000_000;
  if (input.name !== undefined && !text(input.name, 160)) throw invalid("name");
  if (input.slug !== undefined && !text(input.slug, 160)) throw invalid("slug");
  if (input.bookable !== undefined && typeof input.bookable !== "boolean") throw invalid("bookable");
  if (input.durationMinutes != null && !(Number.isInteger(input.durationMinutes) && input.durationMinutes >= 1 && input.durationMinutes <= 1_440)) throw invalid("durationMinutes");
  if (input.description != null && !text(input.description, 2_000)) throw invalid("description");
  if (input.active !== undefined && typeof input.active !== "boolean") throw invalid("active");
  if (input.priceType !== undefined && !(servicePriceTypes as readonly unknown[]).includes(input.priceType)) throw invalid("priceType");
  if (input.priceMinor != null && !amount(input.priceMinor)) throw invalid("priceMinor");
  if (input.priceMaxMinor != null && !(amount(input.priceMaxMinor) && (input.priceMinor == null || input.priceMaxMinor > input.priceMinor))) throw invalid("priceMaxMinor");
  if (input.discountPercent !== undefined && !isDiscountPercent(input.discountPercent)) throw invalid("discountPercent");
}

// Only a range keeps an upper bound, and a price set in person keeps no amount or discount.
function priceColumns(input: { priceType?: ServicePriceType | undefined; priceMinor?: number | null | undefined; priceMaxMinor?: number | null | undefined; discountPercent?: number | undefined }) {
  if (input.priceType === undefined) return input.discountPercent === undefined ? {} : { discountPercent: input.discountPercent };
  return {
    priceType: input.priceType,
    priceMinor: input.priceType === "in_person" ? null : input.priceMinor ?? null,
    priceMaxMinor: input.priceType === "range" ? input.priceMaxMinor ?? null : null,
    ...(input.priceType === "in_person" ? { discountPercent: 0 } : input.discountPercent === undefined ? {} : { discountPercent: input.discountPercent }),
  };
}

export async function createService(
  context: DomainContext,
  input: { userId: string; businessId: string; name: string; slug: string; bookable?: boolean; durationMinutes?: number | null; description?: string; active?: boolean; priceType?: ServicePriceType; priceMinor?: number | null; priceMaxMinor?: number | null; discountPercent?: number },
): Promise<string> {
  assertServiceFields(input);
  const bookable = input.bookable ?? true;
  if (bookable && input.durationMinutes == null) throw Object.assign(new Error("durationMinutes is invalid."), { status: 400 });
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    return (await insertServiceInTransaction(tx, { ...input, bookable, durationMinutes: bookable ? input.durationMinutes ?? null : null })).id;
  });
}

/** Adds a service and refreshes the agent snapshot. Callers authorize first. */
export async function insertServiceInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; name: string; slug: string; bookable?: boolean | undefined; durationMinutes?: number | null | undefined; description?: string | undefined; active?: boolean | undefined; priceType?: ServicePriceType | undefined; priceMinor?: number | null | undefined; priceMaxMinor?: number | null | undefined; discountPercent?: number | undefined },
): Promise<typeof services.$inferSelect> {
  const bookable = input.bookable ?? true;
  const [service] = await tx.insert(services).values({
    businessId: input.businessId,
    name: input.name.trim(),
    slug: input.slug.trim().toLowerCase(),
    bookable,
    durationMinutes: bookable ? input.durationMinutes ?? null : null,
    description: input.description?.trim(),
    ...priceColumns({ ...input, priceType: input.priceType ?? "fixed" }),
    active: input.active ?? true,
  }).returning();
  if (!service) {
    throw new Error("Service could not be created.");
  }
  await enqueueOutbox(tx, {
    topic: "snapshot.refresh",
    businessId: input.businessId,
    aggregateType: "service",
    aggregateId: service.id,
    dedupeKey: `service:${service.id}:snapshot:${Date.now()}`,
    payload: { businessId: input.businessId, reason: "service_created" },
  });
  return service;
}

export async function updateService(
  context: DomainContext,
  input: { userId: string; businessId: string; serviceId: string; name?: string; slug?: string; bookable?: boolean; durationMinutes?: number | null; description?: string | null; active?: boolean; priceType?: ServicePriceType; priceMinor?: number | null; priceMaxMinor?: number | null; discountPercent?: number },
): Promise<void> {
  assertServiceFields(input);
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    // A linked service's event type sets these, and the next sync would undo a change.
    const [current] = await tx.select({ syncSource: services.syncSource, bookable: services.bookable, name: services.name, description: services.description, durationMinutes: services.durationMinutes }).from(services).where(and(eq(services.id, input.serviceId), eq(services.businessId, input.businessId), isNull(services.deletedAt))).limit(1);
    if (!current) throw Object.assign(new Error("Service not found."), { status: 404 });
    if (current.syncSource === "calendar" && ((input.bookable !== undefined && input.bookable !== current.bookable) || (input.name !== undefined && input.name.trim() !== current.name) || (input.durationMinutes !== undefined && input.durationMinutes !== current.durationMinutes) || (input.description !== undefined && (input.description?.trim() || null) !== current.description))) {
      throw Object.assign(new Error("The calendar event type sets this service's name, description and length. Change them in the calendar."), { status: 422, code: "service_synced" });
    }
    const nextBookable = input.bookable ?? current.bookable;
    const nextDurationMinutes = nextBookable ? (input.durationMinutes !== undefined ? input.durationMinutes : current.durationMinutes) : null;
    if (nextBookable && nextDurationMinutes == null) throw Object.assign(new Error("durationMinutes is invalid."), { status: 400 });
    const durationMinutes = !nextBookable ? null : input.durationMinutes;
    if (!await updateServiceInTransaction(tx, { ...input, durationMinutes })) throw Object.assign(new Error("Service not found."), { status: 404 });
  });
}

/** Changes the fields given on a service that isn't deleted and refreshes the snapshot. Null when there is no such service. Callers authorize first. */
export async function updateServiceInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; serviceId: string; name?: string | undefined; slug?: string | undefined; bookable?: boolean | undefined; durationMinutes?: number | null | undefined; description?: string | null | undefined; active?: boolean | undefined; priceType?: ServicePriceType | undefined; priceMinor?: number | null | undefined; priceMaxMinor?: number | null | undefined; discountPercent?: number | undefined },
): Promise<typeof services.$inferSelect | null> {
  const [service] = await tx.update(services).set({
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.slug !== undefined ? { slug: input.slug.trim().toLowerCase() } : {}),
    ...(input.bookable !== undefined ? { bookable: input.bookable } : {}),
    ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : input.bookable === false ? { durationMinutes: null } : {}),
    description: typeof input.description === "string" ? input.description.trim() : input.description,
    ...priceColumns(input),
    active: input.active,
    // The owner's on or off wins over the calendar's: a change to active means the calendar may no longer turn it on.
    ...(input.active !== undefined ? { calendarTurnedOff: sql`case when ${services.active} is distinct from ${input.active} then false else ${services.calendarTurnedOff} end` } : {}),
    updatedAt: new Date(),
  }).where(and(eq(services.id, input.serviceId), eq(services.businessId, input.businessId), isNull(services.deletedAt))).returning();
  if (!service) return null;
  // A price-only item takes no employee assignments.
  if (input.bookable === false) {
    await tx.delete(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), eq(staffServiceAssignments.serviceId, service.id)));
  }
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "service", aggregateId: service.id, dedupeKey: `service:${service.id}:snapshot:${Date.now()}`, payload: { businessId: input.businessId, reason: "service_updated" } });
  return service;
}

/**
 * Deletes a service from the catalog. Appointments still reference it for
 * history, so the row stays, inactive and marked deleted, and its slug is
 * free for a new service.
 */
export async function deleteService(
  context: DomainContext,
  input: { userId: string; businessId: string; serviceId: string },
): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (!await deleteServiceInTransaction(tx, input)) throw Object.assign(new Error("Service not found."), { status: 404 });
  });
}

/** Marks a service deleted, as deleteService explains, and drops its staff. False when there is no such service. Callers authorize first. */
export async function deleteServiceInTransaction(tx: DatabaseTransaction, input: { businessId: string; serviceId: string }): Promise<boolean> {
  const now = new Date();
  const [service] = await tx.update(services).set({ active: false, deletedAt: now, updatedAt: now }).where(and(eq(services.id, input.serviceId), eq(services.businessId, input.businessId), isNull(services.deletedAt))).returning({ id: services.id });
  if (!service) return false;
  await tx.delete(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), eq(staffServiceAssignments.serviceId, service.id)));
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "service", aggregateId: service.id, dedupeKey: `service:${service.id}:snapshot:${Date.now()}`, payload: { businessId: input.businessId, reason: "service_deleted" } });
  return true;
}

/**
 * Makes these staff members the only ones who take the service; an empty list
 * opens it to every active staff member again. Refreshes the snapshot when the
 * assignments change. Callers authorize first and check the service exists.
 * Lists the ids that aren't staff of this business, and changes nothing then.
 */
export async function replaceServiceStaffInTransaction(tx: DatabaseTransaction, input: { businessId: string; serviceId: string; staffIds: readonly string[] }): Promise<{ unknownStaffIds: string[]; changed: boolean }> {
  // Ids come back from the database in lowercase, so compare them that way.
  const wanted = [...new Set(input.staffIds.map((id) => id.toLowerCase()))];
  const known = wanted.length ? (await tx.select({ id: staff.id }).from(staff).where(and(eq(staff.businessId, input.businessId), inArray(staff.id, wanted)))).map((row) => row.id) : [];
  const unknownStaffIds = wanted.filter((id) => !known.includes(id));
  if (unknownStaffIds.length) return { unknownStaffIds, changed: false };
  const current = (await tx.select({ staffId: staffServiceAssignments.staffId }).from(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), eq(staffServiceAssignments.serviceId, input.serviceId)))).map((row) => row.staffId);
  const removed = current.filter((id) => !wanted.includes(id));
  const added = wanted.filter((id) => !current.includes(id));
  if (!removed.length && !added.length) return { unknownStaffIds: [], changed: false };
  if (removed.length) await tx.delete(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), eq(staffServiceAssignments.serviceId, input.serviceId), inArray(staffServiceAssignments.staffId, removed)));
  if (added.length) await tx.insert(staffServiceAssignments).values(added.map((staffId) => ({ businessId: input.businessId, serviceId: input.serviceId, staffId }))).onConflictDoNothing();
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "service", aggregateId: input.serviceId, dedupeKey: `service:${input.serviceId}:staff:${Date.now()}`, payload: { businessId: input.businessId, reason: "assignment_updated" } });
  return { unknownStaffIds: [], changed: true };
}

export async function assignStaffToService(
  context: DomainContext,
  input: { userId: string; businessId: string; staffId: string; serviceId: string },
): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    const [service] = await tx.select({ id: services.id, bookable: services.bookable }).from(services).where(and(eq(services.id, input.serviceId), eq(services.businessId, input.businessId), isNull(services.deletedAt))).limit(1);
    if (!service) throw Object.assign(new Error("Service not found."), { status: 404 });
    if (!service.bookable) throw Object.assign(new Error("Price-only items cannot be assigned to employees."), { status: 400, code: "service_not_bookable" });
    await tx.insert(staffServiceAssignments).values(input).onConflictDoNothing();
    await enqueueOutbox(tx, {
      topic: "snapshot.refresh",
      businessId: input.businessId,
      aggregateType: "staff_service_assignment",
      aggregateId: input.staffId,
      dedupeKey: `assignment:${input.staffId}:${input.serviceId}:${Date.now()}`,
      payload: { businessId: input.businessId, reason: "assignment_updated" },
    });
  });
}

export async function unassignStaffFromService(
  context: DomainContext,
  input: { userId: string; businessId: string; staffId: string; serviceId: string },
): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    await tx.delete(staffServiceAssignments).where(and(eq(staffServiceAssignments.businessId, input.businessId), eq(staffServiceAssignments.staffId, input.staffId), eq(staffServiceAssignments.serviceId, input.serviceId)));
    await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "staff_service_assignment", aggregateId: input.staffId, dedupeKey: `assignment:${input.staffId}:${input.serviceId}:${Date.now()}`, payload: { businessId: input.businessId, reason: "assignment_updated" } });
  });
}

/**
 * Replaces the weekly hours a person set, in the dashboard or the API: the
 * listed windows, other days closed. A day can have several windows. Marks
 * the hours as the operator's, so AI never replaces them, unless only the
 * closures changed. Refreshes the agent snapshot. Given closures
 * replace every closure, including ones that already ended; without them,
 * closures stay as they are. Callers authorize first.
 */
export async function replaceBusinessHoursInTransaction(
  tx: DatabaseTransaction,
  input: {
    businessId: string;
    hours: Array<{ dayOfWeek: number; openMinutes: number; closeMinutes: number }>;
    /** Local times in the business's timezone, such as 2026-12-25T00:00. */
    closures?: Array<{ startsAt: string; endsAt: string; reason?: string | undefined }> | undefined;
  },
): Promise<void> {
  const hours = normalizeHoursWindows(input.hours);
  let closureRows: ReturnType<typeof normalizeClosures> | undefined;
  let sameHours = false;
  // Lock the business row before reading anything, so this write and the
  // worker's generated hours (which lock the same row) can't interleave.
  if (input.closures) {
    const [business] = await tx.select({ timezone: businesses.timezone }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1).for("update");
    if (!business) throw Object.assign(new Error("Business not found."), { status: 404 });
    closureRows = normalizeClosures(input.closures, business.timezone, new Date());
    const current = await tx.select({ dayOfWeek: businessHours.dayOfWeek, openMinutes: businessHours.openMinutes, closeMinutes: businessHours.closeMinutes }).from(businessHours)
      .where(and(eq(businessHours.businessId, input.businessId), isNull(businessHours.staffId))).orderBy(asc(businessHours.dayOfWeek), asc(businessHours.openMinutes));
    sameHours = sameHoursWindows(hours, current);
  }
  // Saving only closures leaves the hours to whoever set them, so AI can still fill an empty week.
  await tx.update(businesses).set({ ...(sameHours ? {} : { hoursSource: "operator" as const }), updatedAt: new Date() }).where(eq(businesses.id, input.businessId));
  if (closureRows) {
    // The hours editor doesn't show a closure's staff-only note, so a closure saved with the same times keeps it.
    const notes = await tx.select({ startsAt: closures.startsAt, endsAt: closures.endsAt, note: closures.note }).from(closures).where(and(eq(closures.businessId, input.businessId), isNull(closures.staffId)));
    await tx.delete(closures).where(and(eq(closures.businessId, input.businessId), isNull(closures.staffId)));
    if (closureRows.length) await tx.insert(closures).values(closureRows.map((closure) => ({ businessId: input.businessId, ...closure, note: notes.find((row) => row.startsAt.getTime() === closure.startsAt.getTime() && row.endsAt.getTime() === closure.endsAt.getTime())?.note ?? null })));
  }
  // Its snapshot refresh picks up the closures too.
  await writeBusinessHoursInTransaction(tx, { businessId: input.businessId, hours, reason: "hours_updated" });
}
