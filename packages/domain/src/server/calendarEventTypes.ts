import { and, eq, isNull } from "drizzle-orm";

import { businesses, enqueueOutbox, services, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";

import type { DomainContext } from "./context";

// Cal.com and Calendly event types become services linked to them. The
// calendar is the source of truth for a linked service: the reconcile job
// copies its name, length, description and price, and its open start times,
// which already apply the event type's schedule, buffers, minimum notice,
// limits and hosts. Unlinked services keep LobbyStack's own availability.

/** What a booking provider says about one of its event types. */
export type ImportedEventType = { id: string; title: string; lengthInMinutes: number; description?: string | null; price?: { amountMinor: number; currency: string } | null; videoOnly: boolean };

/** How long a linked service's slots stay good for booking, like a calendar's busy time. */
export const LINKED_SLOTS_MAX_AGE_MS = 20 * 60_000;
/** How far ahead the reconcile job reads a linked service's slots. */
export const LINKED_SLOTS_HORIZON_MS = 14 * 24 * 60 * 60_000;

const nameKey = (value: string) => value.trim().toLocaleLowerCase();

function slugOf(name: string): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "service";
}

/**
 * Brings a connection's services in line with its event types: links or
 * creates one service per event type, keeps its fields in sync, and unlinks
 * and turns off the service of an event type that's gone. A service with the
 * same name, trimmed and in any case, links instead of a new one. Returns the
 * linked services, for their slots.
 */
/**
 * Whether a service needs the event type's fields: any of them differs, or the
 * service is off. Fields the event type leaves out, such as a description or
 * a price it doesn't have, aren't compared.
 */
export function serviceDiffers(existing: typeof services.$inferSelect, fields: Partial<typeof services.$inferSelect>): boolean {
  return !existing.active || (Object.keys(fields) as Array<keyof typeof fields>).some((key) => existing[key] !== fields[key]);
}

export async function syncCalendarEventTypes(
  context: DomainContext,
  input: { businessId: string; connectionId: string; eventTypes: ImportedEventType[] },
): Promise<{ linked: Array<{ serviceId: string; eventTypeId: string }>; changed: boolean }> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    const rows = await tx.select().from(services).where(and(eq(services.businessId, input.businessId), isNull(services.deletedAt)));
    const usedSlugs = new Set(rows.map((row) => row.slug));
    const wanted = new Map(input.eventTypes.map((eventType) => [eventType.id, eventType]));
    const linked: Array<{ serviceId: string; eventTypeId: string }> = [];
    let changed = false;

    for (const eventType of input.eventTypes) {
      const own = rows.find((row) => row.calendarConnectionId === input.connectionId && row.calendarEventTypeId === eventType.id);
      // Another connection's event type with the same name keeps its own service.
      const sameName = own ? undefined : rows.find((row) => row.syncSource === "manual" && nameKey(row.name) === nameKey(eventType.title));
      const price = eventType.price && eventType.price.currency.toUpperCase() === (business?.currency ?? "USD").toUpperCase() ? eventType.price.amountMinor : undefined;
      const fields = {
        name: eventType.title.trim().slice(0, 160),
        durationMinutes: eventType.lengthInMinutes,
        ...(eventType.description?.trim() ? { description: eventType.description.trim().slice(0, 2_000) } : {}),
        // A price set on the event type replaces the service's; with none, the service keeps what the owner set.
        ...(price !== undefined ? { priceType: "fixed" as const, priceMinor: price, priceMaxMinor: null } : {}),
        meetingLink: eventType.videoOnly,
        calendarConnectionId: input.connectionId,
        calendarEventTypeId: eventType.id,
        syncSource: "calendar" as const,
      };
      const existing = own ?? sameName;
      if (existing) {
        if (serviceDiffers(existing, fields)) {
          await tx.update(services).set({ ...fields, active: true, updatedAt: new Date() }).where(and(eq(services.id, existing.id), eq(services.businessId, input.businessId)));
          changed = true;
        }
        linked.push({ serviceId: existing.id, eventTypeId: eventType.id });
        continue;
      }
      let slug = slugOf(eventType.title);
      for (let suffix = 2; usedSlugs.has(slug); suffix++) slug = `${slugOf(eventType.title).slice(0, 95)}-${suffix}`;
      usedSlugs.add(slug);
      const [created] = await tx.insert(services).values({ businessId: input.businessId, slug, ...fields, ...(price === undefined ? { priceType: "fixed" as const } : {}), active: true }).returning({ id: services.id });
      if (!created) throw new Error("A service for the event type could not be created.");
      linked.push({ serviceId: created.id, eventTypeId: eventType.id });
      changed = true;
    }

    // An event type that's gone leaves its service unlinked and off, so no caller books what the calendar no longer offers.
    for (const row of rows) {
      if (row.calendarConnectionId !== input.connectionId || !row.calendarEventTypeId || wanted.has(row.calendarEventTypeId)) continue;
      await unlinkServiceInTransaction(tx, input.businessId, row.id, { turnOff: true });
      changed = true;
    }
    if (changed) await refreshSnapshotForServices(tx, input.businessId, input.connectionId);
    return { linked, changed };
  });
}

async function unlinkServiceInTransaction(tx: DatabaseTransaction, businessId: string, serviceId: string, options: { turnOff: boolean }): Promise<void> {
  await tx.update(services).set({ calendarConnectionId: null, calendarEventTypeId: null, syncSource: "manual", meetingLink: false, calendarSlots: null, calendarSlotsSyncedAt: null, ...(options.turnOff ? { active: false } : {}), updatedAt: new Date() })
    .where(and(eq(services.id, serviceId), eq(services.businessId, businessId)));
}

/**
 * A disconnected calendar no longer decides its services' times, so they go
 * back to LobbyStack's own availability and stay on. Call it in the
 * disconnect's transaction.
 */
export async function unlinkConnectionServicesInTransaction(tx: DatabaseTransaction, input: { businessId: string; connectionId: string }): Promise<void> {
  const rows = await tx.select({ id: services.id }).from(services).where(and(eq(services.businessId, input.businessId), eq(services.calendarConnectionId, input.connectionId)));
  for (const row of rows) await unlinkServiceInTransaction(tx, input.businessId, row.id, { turnOff: false });
  if (rows.length) await refreshSnapshotForServices(tx, input.businessId, input.connectionId);
}

/** Saves the open start times the provider returned for linked services, read at `syncedAt`. */
export async function saveLinkedServiceSlots(
  context: DomainContext,
  input: { businessId: string; slots: Array<{ serviceId: string; starts: string[] }>; syncedAt: Date },
): Promise<void> {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    for (const { serviceId, starts } of input.slots) {
      const valid = [...new Set(starts.filter((start) => Number.isFinite(Date.parse(start))).map((start) => new Date(start).toISOString()))].sort();
      await tx.update(services).set({ calendarSlots: valid, calendarSlotsSyncedAt: input.syncedAt }).where(and(eq(services.id, serviceId), eq(services.businessId, input.businessId), eq(services.syncSource, "calendar")));
    }
  });
}

async function refreshSnapshotForServices(tx: DatabaseTransaction, businessId: string, connectionId: string): Promise<void> {
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId, aggregateType: "business", aggregateId: businessId, dedupeKey: `calendar-event-types:${connectionId}:snapshot:${Date.now()}`, payload: { businessId, reason: "services_synced" } });
}
