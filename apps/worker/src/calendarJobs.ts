import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { appointments, calendarConnections, contacts, services, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { CALENDAR_SYNC_HORIZON_MS, LINKED_SLOTS_HORIZON_MS, saveLinkedServiceSlots, syncCalendarEventTypes, followCalendarBookingChanges, followCalendarVideoLinks, forgetRetiredCalendarWebhook, getRetiredCalendarConnection, isBookingCalendarProvider, markCalendarConnectionSync, pickCalendarWriter, queueUnsyncedAppointmentSyncs, recordProductEvent, registerCalendarWebhookOnce, resolveCalendarAccessToken, updateAppointmentSyncState, updateAppointmentSyncStateInTransaction, upsertBusyBlocks, type DomainContext } from "@lobbystack/domain";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";
import { redactOtelExceptionText } from "@lobbystack/telemetry/node";
import { calendarProviderLabel, type CalendarBookingChanges, type CalendarProvider } from "@lobbystack/providers/calendar";
import { CALENDAR_RECONNECT_ERROR } from "@lobbystack/shared";
import type { JobResult } from "./handlers";

export type CalendarOperations = Pick<CalendarProvider, "getBusyBlocks" | "upsertEvent" | "deleteEvent" | "refreshAccessToken" | "listEventTypes" | "listSlots"> & {
  /** A provider that pushes changes, as Cal.com and Calendly do, registers a webhook for each connection. */
  registerWebhook?: (input: { accessToken: string; subscriberUrl: string; secret: string }) => Promise<{ webhookId: string }>;
  deleteWebhook?: (input: { accessToken: string; webhookId: string }) => Promise<void>;
  /** A provider whose bookings people can change themselves says which ones they did. */
  getBookingChanges?: (input: { accessToken: string; calendarId?: string; startsAt: string; endsAt: string }) => Promise<CalendarBookingChanges>;
};
/** The configured providers by name; a connection whose provider is missing here is left alone. */
export type CalendarProviders = Partial<Record<string, CalendarOperations>>;
type Dependencies = { domain: DomainContext; calendars?: CalendarProviders };

// A short rate-limit wait passes without a word. A longer one, like a daily cap, tells the operator the booking is late.
const QUIET_RATE_LIMIT_WAIT_MS = 5 * 60_000;

async function secretBox() {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error("Calendar synchronization is not configured.");
  const { SecretBox } = await import("@lobbystack/providers/crypto/secretBox");
  return new SecretBox(key);
}

async function accessToken(dependencies: Dependencies, businessId: string, connectionId: string, calendar: CalendarOperations, forceRefresh = false): Promise<string> {
  const box = await secretBox();
  return await resolveCalendarAccessToken(dependencies.domain, {
    businessId, connectionId, forceRefresh,
    decryptToken: (value) => box.decrypt(value), encryptToken: (value) => box.encrypt(value),
    refreshAccessToken: (input) => calendar.refreshAccessToken(input),
  });
}

export async function syncAppointmentCalendar(dependencies: Dependencies, input: { businessId: string; appointmentId: string }): Promise<JobResult> {
  const { businessId, appointmentId } = input;
  if (!appointmentId) return { status: "skipped", entityId: appointmentId };
  // FOR SHARE makes a calendar switch wait for an event write already running, so its release comes after it.
  // Every connection covering the staff member is read and locked; pickCalendarWriter chooses the one that gets the appointment.
  // A service linked to an event type goes to that event type, on its own connection.
  const load = async (tx: DatabaseTransaction) => {
    const rows = await tx.select({
      id: appointments.id, status: appointments.status, startsAt: appointments.startsAt, endsAt: appointments.endsAt,
      timezone: appointments.timezone, externalEventId: appointments.calendarExternalId, serviceName: services.name,
      contactName: contacts.name, contactPhone: contacts.phone, contactEmail: contacts.email,
      connectionId: calendarConnections.id, calendarId: calendarConnections.selectedCalendarId, connectionStatus: calendarConnections.status,
      provider: calendarConnections.provider, staffId: calendarConnections.staffId,
      linkedConnectionId: services.calendarConnectionId, linkedEventTypeId: services.calendarEventTypeId,
    }).from(appointments)
      .innerJoin(services, and(eq(services.id, appointments.serviceId), eq(services.businessId, businessId)))
      .leftJoin(contacts, and(eq(contacts.id, appointments.contactId), eq(contacts.businessId, businessId)))
      .innerJoin(calendarConnections, and(eq(calendarConnections.businessId, businessId), ne(calendarConnections.status, "disconnected"), or(isNull(calendarConnections.staffId), eq(calendarConnections.staffId, appointments.staffId), eq(calendarConnections.id, services.calendarConnectionId))))
      .where(and(eq(appointments.id, appointmentId), eq(appointments.businessId, businessId)))
      .orderBy(asc(calendarConnections.id)).for("share", { of: calendarConnections });
    const linked = rows.find((row) => row.linkedEventTypeId && row.connectionId === row.linkedConnectionId);
    if (linked) return { ...linked, calendarId: linked.linkedEventTypeId };
    return pickCalendarWriter(rows.filter((row) => row.connectionId !== row.linkedConnectionId || !row.linkedEventTypeId), (row) => ({ id: row.connectionId, provider: row.provider, staffId: row.staffId, selectedCalendarId: row.calendarId }));
  };
  const initial = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, load);
  if (!initial?.calendarId) {
    await updateAppointmentSyncState(dependencies.domain, { businessId, appointmentId, state: "not_required" });
    return { status: "skipped", entityId: appointmentId };
  }
  const provider = dependencies.calendars?.[initial.provider];
  if (!provider) {
    // The appointment belongs in a calendar this worker can't reach. Failing it alerts the operator, once per appointment time.
    await updateAppointmentSyncState(dependencies.domain, { businessId, appointmentId, state: "failed", error: `${calendarProviderLabel(initial.provider)} isn't set up on this server.` });
    return { status: "skipped", entityId: appointmentId };
  }
  let tokenResolved = false;
  try {
    // Commit refreshed credentials independently before external event writes.
    // No nested pool acquisition while the appointment sync lock is held.
    const token = await accessToken(dependencies, businessId, initial.connectionId, provider, initial.connectionStatus === "error");
    tokenResolved = true;
    return await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`calendar:appointment:${appointmentId}`}, 0))`);
      const current = await load(tx);
      if (!current?.calendarId) return { status: "skipped", entityId: appointmentId };
      if (current.connectionId !== initial.connectionId || current.calendarId !== initial.calendarId) throw new Error("Calendar selection changed during synchronization.");
      const clientEventId = `a${createHash("sha256").update(current.id).digest("hex").slice(0, 31)}`;
      // Durable current state wins over a delayed or out-of-order job payload.
      if (current.status === "canceled" || current.status === "cancelled") {
        await provider.deleteEvent({ accessToken: token, calendarId: current.calendarId, eventId: current.externalEventId ?? clientEventId, appointmentId });
        await updateAppointmentSyncStateInTransaction(tx, { businessId, appointmentId, state: "synced" });
      } else {
        const external = await provider.upsertEvent({
          accessToken: token, calendarId: current.calendarId, clientEventId, ...(current.externalEventId ? { eventId: current.externalEventId } : {}), title: current.serviceName, startsAt: current.startsAt.toISOString(), endsAt: current.endsAt.toISOString(), ...(current.contactName ? { description: `Appointment for ${current.contactName}` } : {}),
          appointmentId, timezone: current.timezone, attendee: { name: current.contactName, phone: current.contactPhone, email: current.contactEmail },
        });
        await updateAppointmentSyncStateInTransaction(tx, { businessId, appointmentId, state: "synced", externalEventId: external.externalEventId, videoUrl: external.videoUrl ?? null });
      }
      return { status: "completed", entityId: appointmentId };
    });
  } catch (error) {
    const message = error instanceof Error ? redactOtelExceptionText(error.message) : "Calendar synchronization failed.";
    // A provider's rate limit says when to come back, which doesn't spend one of the job's attempts.
    const { retryAfterMs } = error as { retryAfterMs?: unknown };
    if (typeof retryAfterMs === "number") {
      if (retryAfterMs > QUIET_RATE_LIMIT_WAIT_MS) await updateAppointmentSyncState(dependencies.domain, { businessId, appointmentId, state: "failed", error: message });
      return { status: "deferred", entityId: appointmentId, retryAt: new Date(Date.now() + retryAfterMs) };
    }
    await updateAppointmentSyncState(dependencies.domain, { businessId, appointmentId, state: "failed", error: message });
    if (message !== "Calendar selection changed during synchronization.") {
      // Booking treats a connection in error as stale, so a failed event write fails only this appointment.
      if (!tokenResolved) await markCalendarConnectionSync(dependencies.domain, { businessId, connectionId: initial.connectionId, error: message });
      try {
        await recordProductEvent(dependencies.domain, {
          name: "integration.calendar_sync_failed",
          businessId,
          distinctId: getPostHogDistinctIdForBusinessSystem(businessId),
          actorType: "worker",
          properties: { appointmentId, provider: initial.provider },
        });
      } catch {
        // Product telemetry is best-effort and must not mask the provider error.
      }
    }
    throw error;
  }
}

/** Deletes the event a released booking left in a calendar its connection no longer writes it to. */
export async function deleteReleasedCalendarEvent(dependencies: Dependencies, input: { businessId: string; appointmentId: string; connectionId: string; calendarId: string; eventId: string }): Promise<JobResult> {
  const { businessId, appointmentId, connectionId, calendarId, eventId } = input;
  if (!dependencies.calendars || !connectionId || !calendarId || !eventId) return { status: "skipped", entityId: appointmentId };
  const { connection, currentEventId } = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => ({
    connection: (await tx.select({ status: calendarConnections.status, selectedCalendarId: calendarConnections.selectedCalendarId, provider: calendarConnections.provider }).from(calendarConnections).where(and(eq(calendarConnections.id, connectionId), eq(calendarConnections.businessId, businessId))).limit(1))[0],
    currentEventId: (await tx.select({ eventId: appointments.calendarExternalId }).from(appointments).where(and(eq(appointments.id, appointmentId), eq(appointments.businessId, businessId))).limit(1))[0]?.eventId,
  }));
  // A disconnected connection has no token left. Event ids repeat across calendars, so a connection
  // switched back to this calendar that wrote the booking again holds a live event under this id.
  if (!connection || connection.status === "disconnected" || (connection.selectedCalendarId === calendarId && currentEventId === eventId)) return { status: "skipped", entityId: appointmentId };
  // A booking provider's id names one booking anywhere, so one an appointment holds again is live, whichever event type it's on.
  if (isBookingCalendarProvider(connection.provider) && await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => (await tx.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.businessId, businessId), eq(appointments.calendarExternalId, eventId))).limit(1)).length > 0)) return { status: "skipped", entityId: appointmentId };
  const provider = dependencies.calendars[connection.provider];
  if (!provider) return { status: "skipped", entityId: appointmentId };
  await provider.deleteEvent({ accessToken: await accessToken(dependencies, businessId, connectionId, provider), calendarId, eventId, appointmentId, ...(currentEventId && currentEventId !== eventId ? { keepEventId: currentEventId } : {}) });
  return { status: "completed", entityId: appointmentId };
}

/**
 * What a reconcile reads from one connection. "calendar": the picked calendar
 * books every appointment, so busy time and booking changes come from it.
 * "eventTypes": linked services book on several event types, so booking
 * changes come from all of them, and busy time from the picked calendar if
 * there is one. "none": nothing to read.
 */
type ConnectionMode = { kind: "calendar"; busyCalendarId: string } | { kind: "eventTypes"; busyCalendarId: string | null } | { kind: "none"; busyCalendarId: null };

function connectionMode(calendarId: string | null, linkedServices: number): ConnectionMode {
  if (linkedServices) return { kind: "eventTypes", busyCalendarId: calendarId };
  return calendarId ? { kind: "calendar", busyCalendarId: calendarId } : { kind: "none", busyCalendarId: null };
}

/** Syncs the business's live connections, or only `connectionId`, as a webhook delivery asks. */
export async function reconcileBusinessCalendar(dependencies: Dependencies, businessId: string, connectionId?: string): Promise<JobResult> {
  if (!dependencies.calendars) return { status: "skipped", entityId: businessId };
  const connections = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => tx.select({ id: calendarConnections.id, provider: calendarConnections.provider, calendarId: calendarConnections.selectedCalendarId, staffId: calendarConnections.staffId, status: calendarConnections.status, webhookId: calendarConnections.externalWebhookId }).from(calendarConnections).where(and(eq(calendarConnections.businessId, businessId), ne(calendarConnections.status, "disconnected"), connectionId ? eq(calendarConnections.id, connectionId) : undefined)));
  let synced = 0;
  let failures = 0;
  let retryAfterMs = 0;
  for (const connection of connections) {
    const provider = dependencies.calendars[connection.provider];
    if (!provider) continue;
    // Connecting OAuth does not authorize writes to the implicit primary calendar. A booking provider's
    // event types still become services, which book without a calendar picked.
    if (!connection.calendarId && !provider.listEventTypes) continue;
    try {
      const token = await accessToken(dependencies, businessId, connection.id, provider, connection.status === "error");
      // A push provider's busy time is only as fresh as its webhook, so the connection fails until one is registered.
      if (provider.registerWebhook && !connection.webhookId) await registerWebhook(dependencies, provider, { businessId, connectionId: connection.id, providerName: connection.provider, accessToken: token });
      const startsAt = new Date();
      const endsAt = new Date(startsAt.getTime() + CALENDAR_SYNC_HORIZON_MS);
      const linked = provider.listEventTypes ? await syncEventTypes(dependencies, provider, { businessId, connectionId: connection.id, accessToken: token, startsAt }) : [];
      const mode = connectionMode(connection.calendarId, linked.length);
      if (mode.busyCalendarId) {
        const blocks = await provider.getBusyBlocks({ accessToken: token, calendarId: mode.busyCalendarId, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() });
        await upsertBusyBlocks(dependencies.domain, { businessId, connectionId: connection.id, calendarId: mode.busyCalendarId, syncStartedAt: startsAt, blocks: blocks.map((block) => ({ ...block, ...(connection.staffId ? { staffId: connection.staffId } : {}) })) });
      }
      if (provider.getBookingChanges && mode.kind !== "none") {
        const changes = await provider.getBookingChanges({ accessToken: token, ...(mode.kind === "calendar" ? { calendarId: mode.busyCalendarId } : {}), startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() });
        await followCalendarBookingChanges(dependencies.domain, { businessId, provider: calendarProviderLabel(connection.provider), changes });
        if (changes.videoLinks?.length) await followCalendarVideoLinks(dependencies.domain, { businessId, links: changes.videoLinks });
      }
      await queueUnsyncedAppointmentSyncs(dependencies.domain, { businessId, connectionId: connection.id });
      synced++;
    } catch (error) {
      // A rate limit says nothing about the calendar, so the connection stays as it was and keeps taking bookings.
      const { retryAfterMs: wait } = error as { retryAfterMs?: unknown };
      if (typeof wait === "number") {
        retryAfterMs = Math.max(retryAfterMs, wait);
        continue;
      }
      const message = error instanceof Error ? redactOtelExceptionText(error.message) : "Calendar synchronization failed.";
      if (message === "Calendar selection changed during synchronization.") continue;
      // Only a rejected grant needs the operator to reconnect; the dashboard tells them so from this message.
      const failure = error as { reconnectRequired?: unknown; responseStatus?: unknown };
      const rejected = failure.reconnectRequired === true || failure.responseStatus === 401 || failure.responseStatus === 403;
      await markCalendarConnectionSync(dependencies.domain, { businessId, connectionId: connection.id, error: rejected ? CALENDAR_RECONNECT_ERROR : message });
      failures++;
    }
  }
  if (failures) throw new Error(`Calendar synchronization failed for ${failures} connection(s).`);
  if (retryAfterMs) return { status: "deferred", entityId: businessId, retryAt: new Date(Date.now() + retryAfterMs) };
  return { status: synced ? "completed" : "skipped", entityId: `${businessId}:${synced}` };
}

/**
 * Brings the connection's event types in as linked services and copies each
 * one's open start times for the next two weeks. Returns the linked services.
 */
async function syncEventTypes(dependencies: Dependencies, provider: CalendarOperations, input: { businessId: string; connectionId: string; accessToken: string; startsAt: Date }): Promise<Array<{ serviceId: string; eventTypeId: string }>> {
  const eventTypes = await provider.listEventTypes!({ accessToken: input.accessToken });
  const { linked } = await syncCalendarEventTypes(dependencies.domain, { businessId: input.businessId, connectionId: input.connectionId, eventTypes });
  if (!provider.listSlots || !linked.length) return linked;
  const endsAt = new Date(input.startsAt.getTime() + LINKED_SLOTS_HORIZON_MS);
  const slots: Array<{ serviceId: string; starts: string[] }> = [];
  for (const link of linked) slots.push({ serviceId: link.serviceId, starts: await provider.listSlots({ accessToken: input.accessToken, eventTypeId: link.eventTypeId, startsAt: input.startsAt.toISOString(), endsAt: endsAt.toISOString() }) });
  await saveLinkedServiceSlots(dependencies.domain, { businessId: input.businessId, slots, syncedAt: input.startsAt });
  return linked;
}

async function registerWebhook(dependencies: Dependencies, provider: CalendarOperations, input: { businessId: string; connectionId: string; providerName: string; accessToken: string }): Promise<void> {
  const box = await secretBox();
  const baseUrl = (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
  // Under a lease on the connection, so two syncs at once register one webhook between them.
  await registerCalendarWebhookOnce(dependencies.domain, {
    businessId: input.businessId, connectionId: input.connectionId,
    discard: async (webhookId) => { await provider.deleteWebhook?.({ accessToken: input.accessToken, webhookId }); },
    register: async () => {
      const secret = randomBytes(32).toString("hex");
      const { webhookId } = await provider.registerWebhook!({ accessToken: input.accessToken, subscriberUrl: `${baseUrl}/api/webhooks/${input.providerName}/${input.connectionId}`, secret });
      return { externalWebhookId: webhookId, encryptedWebhookSecret: box.encrypt(secret) };
    },
  });
}

/**
 * Retires a disconnected booking provider connection with the tokens the disconnect kept:
 * cancels the upcoming bookings it made, which its public booking page would
 * otherwise still show as taken, removes its webhook, then forgets the tokens.
 * A connection reconnected in the meantime keeps everything.
 */
export async function retireCalendarWebhook(dependencies: Dependencies, input: { businessId: string; connectionId: string; cancel?: Array<{ appointmentId: string; calendarId: string; eventId: string }> }): Promise<JobResult> {
  const { cancel = [], ...connection } = input;
  const retired = await getRetiredCalendarConnection(dependencies.domain, connection);
  if (!retired) return { status: "skipped", entityId: input.connectionId };
  const provider = dependencies.calendars?.[retired.provider];
  if (provider) {
    const box = await secretBox();
    try {
      // A refresh rotates the refresh token, so the new one is saved before any call: a retry after a failure uses it.
      const token = await resolveCalendarAccessToken(dependencies.domain, { ...connection, retired: true, decryptToken: (value) => box.decrypt(value), encryptToken: (value) => box.encrypt(value), refreshAccessToken: (refresh) => provider.refreshAccessToken(refresh) });
      // Cancelling skips a booking that's already gone, so a retry repeats none of the finished ones.
      for (const booking of cancel) await provider.deleteEvent({ accessToken: token, calendarId: booking.calendarId, eventId: booking.eventId, appointmentId: booking.appointmentId });
      if (retired.externalWebhookId && provider.deleteWebhook) await provider.deleteWebhook({ accessToken: token, webhookId: retired.externalWebhookId });
    } catch (error) {
      // A revoked grant can't cancel or remove anything. Its webhook's deliveries reach a disconnected connection, which the route ignores.
      const failure = error as { reconnectRequired?: unknown; responseStatus?: unknown };
      if (failure.reconnectRequired !== true && failure.responseStatus !== 401 && failure.responseStatus !== 403) throw error;
    }
  }
  await forgetRetiredCalendarWebhook(dependencies.domain, input);
  return { status: "completed", entityId: input.connectionId };
}
