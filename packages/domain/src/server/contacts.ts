import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";

import { appointments, auditLogs, calls, contacts, conversations, enqueueOutbox, inOrder, messages, services, staff, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";

import { requireBusinessAdmin, requireBusinessMembership } from "../authz";
import { loadContactAddressInTransaction, normalizeContactAddress, saveContactAddressInTransaction, type ContactAddress } from "./contactAddresses";
import { contactPasscodeStatusInTransaction } from "./contactPasscodes";
import { resetSmsConsentForNewPhone } from "./contactSmsConsent";
import type { DomainContext } from "./context";
import { emitWebhookEventInTransaction } from "./publicApi/webhooks";

/**
 * The business's contact for this phone, created when missing. A text and a
 * call (or two texts) from a new number can race here: the second insert waits
 * on the unique (business_id, phone) index, does nothing, and reads the row the
 * first one committed instead of failing the whole request.
 */
export async function findOrCreateContactByPhone(tx: DatabaseTransaction, input: { businessId: string; phone: string; name?: string | undefined }) {
  const columns = { id: contacts.id, smsConsentStatus: contacts.smsConsentStatus, operatorBlockedAt: contacts.operatorBlockedAt };
  const find = async () => (await tx.select(columns).from(contacts).where(and(eq(contacts.businessId, input.businessId), eq(contacts.phone, input.phone))).limit(1))[0];
  const found = await find();
  if (found) return { contact: found, created: false };
  const [inserted] = await tx.insert(contacts).values({ businessId: input.businessId, phone: input.phone, name: input.name }).onConflictDoNothing().returning(columns);
  if (inserted) return { contact: inserted, created: true };
  const raced = await find();
  if (!raced) throw new Error("Contact could not be created.");
  return { contact: raced, created: false };
}

/**
 * The contact with this email, in any case, or a new one. For someone who
 * books with an email and no phone, such as a website caller. Contacts may
 * share an email, so the oldest one wins.
 */
export async function findOrCreateContactByEmail(tx: DatabaseTransaction, input: { businessId: string; email: string; name?: string | undefined }) {
  const email = input.email.trim();
  const columns = { id: contacts.id, smsConsentStatus: contacts.smsConsentStatus, operatorBlockedAt: contacts.operatorBlockedAt };
  const [found] = await tx.select(columns).from(contacts).where(and(eq(contacts.businessId, input.businessId), sql`lower(${contacts.email}) = lower(${email})`)).orderBy(asc(contacts.createdAt)).limit(1);
  if (found) return { contact: found, created: false };
  const [inserted] = await tx.insert(contacts).values({ businessId: input.businessId, email, name: input.name }).returning(columns);
  if (!inserted) throw new Error("Contact could not be created.");
  return { contact: inserted, created: true };
}

/** Another contact already has this phone number. `contactId` is that contact, when known. */
export class ContactPhoneTakenError extends Error {
  readonly status = 409;
  readonly code = "contact_exists";
  constructor(readonly contactId: string | null) {
    super(contactId ? `A contact with this phone number already exists: ${contactId}.` : "A contact with this phone number already exists.");
  }
}

/**
 * Adds a contact and emits contact.created. A phone another contact has
 * throws ContactPhoneTakenError naming it. Two inserts racing on one number
 * fail on the unique index instead, which callers report the same way.
 */
export async function insertContactInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; name?: string | undefined; phone?: string | undefined; email?: string | undefined; preferredLocale?: string | undefined; timezone?: string | undefined; address?: ContactAddress | null | undefined },
): Promise<typeof contacts.$inferSelect> {
  if (input.phone) {
    const [existing] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.businessId, input.businessId), eq(contacts.phone, input.phone))).limit(1);
    if (existing) throw new ContactPhoneTakenError(existing.id);
  }
  const [row] = await tx.insert(contacts).values({ businessId: input.businessId, name: input.name, phone: input.phone, email: input.email, preferredLocale: input.preferredLocale, timezone: input.timezone }).returning();
  if (!row) throw new Error("The contact could not be created.");
  if (input.address) await saveContactAddressInTransaction(tx, { businessId: input.businessId, contactId: row.id, address: input.address });
  await emitWebhookEventInTransaction(tx, { businessId: input.businessId, type: "contact.created", resourceId: row.id });
  return row;
}

function isUniqueViolation(error: unknown): boolean {
  const cause = typeof error === "object" && error !== null && "cause" in error ? (error as { cause: unknown }).cause : undefined;
  return [error, cause].some((value) => typeof value === "object" && value !== null && "code" in value && (value as { code: unknown }).code === "23505");
}

/**
 * An operator adds a contact by hand. Like editing one, it takes an owner or
 * admin. A phone another contact has throws ContactPhoneTakenError.
 */
export async function createContact(
  context: DomainContext,
  input: { userId: string; businessId: string; name: string; phone?: string | undefined; email?: string | undefined },
): Promise<{ contactId: string }> {
  try {
    return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async (tx) => {
      await requireBusinessAdmin(tx, input);
      const row = await insertContactInTransaction(tx, { businessId: input.businessId, name: input.name, phone: input.phone, email: input.email });
      await tx.insert(auditLogs).values({ businessId: input.businessId, actorUserId: input.userId, eventType: "contact.created", entityType: "contact", entityId: row.id, payload: { source: "operator" } });
      await enqueueOutbox(tx, { topic: "realtime.publish", businessId: input.businessId, aggregateType: "contact", aggregateId: row.id, dedupeKey: `contact:${row.id}:created`, payload: { type: "conversation.updated", entityId: row.id } });
      return { contactId: row.id };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ContactPhoneTakenError(null);
    throw error;
  }
}

/**
 * The stored channel values a contact used: call transports and conversation
 * channels. A call's conversation is always `voice`, so call transports decide
 * between phone and web calls. Website chats carry their contact on the
 * conversation, so a widget visitor linked to the contact later adds nothing.
 */
function contactChannelsSql(businessId: string) {
  return sql<string[]>`array(
    select "channel_calls"."transport" from "calls" as "channel_calls" where "channel_calls"."contact_id" = "contacts"."id" and "channel_calls"."business_id" = ${businessId}
    union
    select "channel_conversations"."channel" from "conversations" as "channel_conversations" where "channel_conversations"."contact_id" = "contacts"."id" and "channel_conversations"."business_id" = ${businessId} and "channel_conversations"."channel" <> 'voice'
    order by 1
  )`;
}

/**
 * A contact's conversation ids. Website chats count only when the conversation
 * itself names the contact: the link is set when the chat starts or when its
 * visitor first identifies, and never follows the visitor to a later contact.
 */
function contactConversationIdsSql(businessId: string, contactId: SQL) {
  return sql`(select "owned_conversations"."id" from "conversations" as "owned_conversations" where "owned_conversations"."business_id" = ${businessId} and "owned_conversations"."contact_id" = ${contactId})`;
}

/** A search's words must each be found in the name, phone or email. A number matches however it is written: "416 555" finds "+14165550100". */
export function contactSearchFilters(search: string | undefined): SQL[] {
  return (search?.split(/\s+/u).filter(Boolean) ?? []).map((word) => {
    const like = `%${word.replace(/[\\%_]/gu, "\\$&")}%`;
    const digits = word.replace(/\D/gu, "");
    return or(
      ilike(contacts.name, like),
      ilike(contacts.phone, like),
      ilike(contacts.email, like),
      ...(digits ? [sql`regexp_replace(${contacts.phone}, '[^0-9]', '', 'g') like ${`%${digits}%`}`] : []),
    )!;
  });
}

export async function listContacts(
  context: DomainContext,
  input: { userId: string; businessId: string; search?: string; limit?: number; offset?: number },
) {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
    const offset = Math.max(Math.trunc(input.offset ?? 0), 0);
    const search = input.search?.trim();
    const filter = and(eq(contacts.businessId, input.businessId), ...contactSearchFilters(search));
    const contactConversationIds = contactConversationIdsSql(input.businessId, sql`"contacts"."id"`);
    // Match the original contact activity order; profile edits are not interactions.
    const lastInteractionAt = sql<Date>`greatest(
      ${contacts.createdAt},
      (select max("activity_calls"."started_at") from "calls" as "activity_calls" where "activity_calls"."contact_id" = "contacts"."id" and "activity_calls"."business_id" = ${input.businessId}),
      (select max("activity_messages"."created_at") from "messages" as "activity_messages" where "activity_messages"."business_id" = ${input.businessId} and "activity_messages"."conversation_id" in ${contactConversationIds}),
      (select max("activity_appointments"."starts_at") from "appointments" as "activity_appointments" where "activity_appointments"."contact_id" = "contacts"."id" and "activity_appointments"."business_id" = ${input.businessId} and "activity_appointments"."starts_at" <= now())
    )`;
    const [rows, total] = await inOrder([
      () => tx.select({
        id: contacts.id,
        name: contacts.name,
        phone: contacts.phone,
        email: contacts.email,
        timezone: contacts.timezone,
        preferredLocale: contacts.preferredLocale,
        smsConsentStatus: contacts.smsConsentStatus,
        smsConsentUpdatedAt: contacts.smsConsentUpdatedAt,
        smsConsentSource: contacts.smsConsentSource,
        operatorBlockedAt: contacts.operatorBlockedAt,
        createdAt: contacts.createdAt,
        updatedAt: contacts.updatedAt,
        lastInteractionAt,
        callCount: sql<number>`(select count(*) from "calls" as "contact_calls" where "contact_calls"."contact_id" = "contacts"."id" and "contact_calls"."business_id" = ${input.businessId})`,
        messageCount: sql<number>`(select count(*) from "messages" as "contact_messages" where "contact_messages"."business_id" = ${input.businessId} and "contact_messages"."conversation_id" in ${contactConversationIds})`,
        appointmentCount: sql<number>`(select count(*) from "appointments" as "contact_appointments" where "contact_appointments"."contact_id" = "contacts"."id" and "contact_appointments"."business_id" = ${input.businessId})`,
        channels: contactChannelsSql(input.businessId),
      }).from(contacts).where(filter).orderBy(desc(lastInteractionAt), asc(contacts.id)).limit(limit + 1).offset(offset),
      () => tx.select({ count: count() }).from(contacts).where(filter),
    ]);
    return { contacts: rows.slice(0, limit), pagination: { limit, offset, total: Number(total[0]?.count ?? 0), hasNext: rows.length > limit } };
  });
}

export async function getContactDetail(
  context: DomainContext,
  input: { userId: string; businessId: string; contactId: string },
) {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const found = (await tx.select({ contact: contacts, channels: contactChannelsSql(input.businessId) }).from(contacts).where(and(eq(contacts.id, input.contactId), eq(contacts.businessId, input.businessId))).limit(1))[0];
    if (!found) return { contact: null, channels: [], address: null, passcode: null, calls: [], messages: [], appointments: [], activityCounts: { calls: 0, messages: 0, appointments: 0, conversations: 0 } };
    const { contact, channels } = found;
    const contactConversationIds = contactConversationIdsSql(input.businessId, sql`${input.contactId}::uuid`);
    const contactMessages = and(eq(messages.businessId, input.businessId), sql`${messages.conversationId} in ${contactConversationIds}`);
    const [recentCalls, recentMessages, recentAppointments, callCount, messageCount, appointmentCount, conversationCount, passcode, address] = await inOrder([
      () => tx.select({ id: calls.id, status: calls.status, disposition: calls.disposition, transport: calls.transport, startedAt: calls.startedAt, endedAt: calls.endedAt, providerDurationSeconds: calls.providerDurationSeconds }).from(calls).where(and(eq(calls.businessId, input.businessId), eq(calls.contactId, input.contactId))).orderBy(desc(calls.startedAt)).limit(25),
      () => tx.select({ id: messages.id, conversationId: messages.conversationId, direction: messages.direction, channel: messages.channel, body: messages.body, status: messages.status, createdAt: messages.createdAt }).from(messages).where(contactMessages).orderBy(desc(messages.createdAt)).limit(50),
      () => tx.select({ id: appointments.id, startsAt: appointments.startsAt, endsAt: appointments.endsAt, timezone: appointments.timezone, status: appointments.status, sourceChannel: appointments.sourceChannel, calendarSyncState: appointments.calendarSyncState, serviceName: services.name, staffName: staff.name }).from(appointments).innerJoin(services, and(eq(services.id, appointments.serviceId), eq(services.businessId, input.businessId))).innerJoin(staff, and(eq(staff.id, appointments.staffId), eq(staff.businessId, input.businessId))).where(and(eq(appointments.businessId, input.businessId), eq(appointments.contactId, input.contactId))).orderBy(desc(appointments.startsAt)).limit(25),
      () => tx.select({ count: count() }).from(calls).where(and(eq(calls.businessId, input.businessId), eq(calls.contactId, input.contactId))),
      () => tx.select({ count: count() }).from(messages).where(contactMessages),
      () => tx.select({ count: count() }).from(appointments).where(and(eq(appointments.businessId, input.businessId), eq(appointments.contactId, input.contactId))),
      () => tx.select({ count: count() }).from(conversations).where(and(eq(conversations.businessId, input.businessId), sql`${conversations.id} in ${contactConversationIds}`)),
      // Whether the contact has a keypad PIN, never the PIN or its hash.
      () => contactPasscodeStatusInTransaction(tx, { businessId: input.businessId, contactId: input.contactId }),
      () => loadContactAddressInTransaction(tx, { businessId: input.businessId, contactId: input.contactId }),
    ]);
    return { contact, channels, address, passcode, calls: recentCalls, messages: recentMessages, appointments: recentAppointments, activityCounts: { calls: Number(callCount[0]?.count ?? 0), messages: Number(messageCount[0]?.count ?? 0), appointments: Number(appointmentCount[0]?.count ?? 0), conversations: Number(conversationCount[0]?.count ?? 0) } };
  });
}

/**
 * An operator corrects a contact's name, phone, email or address, for example a name the agent misheard.
 * The agent only fills a name that is empty, so a corrected name stays. Null clears a name, an email or the
 * address, which is replaced whole; a phone can change but not be removed. A phone another contact has throws ContactPhoneTakenError.
 * Consent belongs to the number that gave it: a new number starts without it, and an opt-out stays.
 */
export async function updateContactDetails(
  context: DomainContext,
  input: { userId: string; businessId: string; contactId: string; name?: string | null | undefined; phone?: string | undefined; email?: string | null | undefined; address?: ContactAddress | null | undefined },
): Promise<{ contactId: string; name: string | null; phone: string | null; email: string | null; address?: ContactAddress | null } | null> {
  try {
    return await withBusinessTransaction(context.db, { userId: input.userId, businessId: input.businessId, actorType: "operator" }, async tx => {
      await requireBusinessAdmin(tx, input);
      if (input.name === undefined && input.phone === undefined && input.email === undefined && input.address === undefined) throw Object.assign(new Error("Send a name, a phone, an email or an address to update."), { status: 400 });
      const [current] = await tx.select({ id: contacts.id, name: contacts.name, phone: contacts.phone, email: contacts.email }).from(contacts).where(and(eq(contacts.id, input.contactId), eq(contacts.businessId, input.businessId))).limit(1).for("update");
      if (!current) return null;
      const address = input.address === undefined ? undefined : normalizeContactAddress(input.address);
      // Only a field that actually differs is written, so saving without changes leaves no audit entry.
      const phoneChanged = input.phone !== undefined && input.phone !== current.phone;
      const patch = {
        ...(input.name !== undefined && input.name !== current.name ? { name: input.name } : {}),
        ...(phoneChanged ? { phone: input.phone! } : {}),
        ...(input.email !== undefined && input.email !== current.email ? { email: input.email } : {}),
      };
      const addressChanged = address !== undefined && await saveContactAddressInTransaction(tx, { businessId: input.businessId, contactId: current.id, address });
      // The address comes back only when the edit sent one.
      const savedAddress = address !== undefined ? { address } : {};
      const fields = [...Object.keys(patch), ...(addressChanged ? ["address"] : [])];
      if (!fields.length) return { contactId: current.id, name: current.name, phone: current.phone, email: current.email, ...savedAddress };
      if (phoneChanged) {
        const [taken] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.businessId, input.businessId), eq(contacts.phone, input.phone!))).limit(1);
        if (taken) throw new ContactPhoneTakenError(taken.id);
      }
      // A new address still counts as an edit of the contact.
      const [contact] = await tx.update(contacts).set({ ...patch, updatedAt: new Date() }).where(and(eq(contacts.id, input.contactId), eq(contacts.businessId, input.businessId))).returning({ id: contacts.id, name: contacts.name, phone: contacts.phone, email: contacts.email });
      if (!contact) return null;
      if (phoneChanged) await resetSmsConsentForNewPhone(tx, { businessId: input.businessId, contactId: contact.id, phone: contact.phone!, source: `operator:${input.userId}` });
      await tx.insert(auditLogs).values({ businessId: input.businessId, actorUserId: input.userId, eventType: "contact.updated", entityType: "contact", entityId: contact.id, payload: { fields } });
      await enqueueOutbox(tx, { topic: "realtime.publish", businessId: input.businessId, aggregateType: "contact", aggregateId: input.contactId, dedupeKey: `contact:${input.contactId}:updated:${Date.now()}`, payload: { type: "conversation.updated", entityId: input.contactId } });
      return { contactId: contact.id, name: contact.name, phone: contact.phone, email: contact.email, ...savedAddress };
    });
  } catch (error) {
    // Two edits racing onto one number fail on the unique index, which reads the same way.
    if (isUniqueViolation(error)) throw new ContactPhoneTakenError(null);
    throw error;
  }
}

/** The dashboard can delete standalone contacts; linked history must remain intact. */
export async function deleteContact(
  context: DomainContext,
  input: { userId: string; businessId: string; contactId: string },
): Promise<boolean> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async tx => {
    await requireBusinessAdmin(tx, input);
    const contact = (await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, input.contactId), eq(contacts.businessId, input.businessId))).limit(1).for("update"))[0];
    if (!contact) return false;
    const [linkedCalls, linkedConversations, linkedAppointments] = await inOrder([
      () => tx.select({ id: calls.id }).from(calls).where(and(eq(calls.businessId, input.businessId), eq(calls.contactId, input.contactId))).limit(1),
      // Also count chats from the contact's widget visitors, so a chat that is not
      // attributed yet keeps the contact, and its visitor link, in place.
      () => tx.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.businessId, input.businessId), or(eq(conversations.contactId, input.contactId), sql`${conversations.widgetVisitorId} in (select "linked_visitors"."id" from "widget_visitors" as "linked_visitors" where "linked_visitors"."business_id" = ${input.businessId} and "linked_visitors"."contact_id" = ${input.contactId})`))).limit(1),
      () => tx.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.businessId, input.businessId), eq(appointments.contactId, input.contactId))).limit(1),
    ]);
    if (linkedCalls.length || linkedConversations.length || linkedAppointments.length) {
      throw Object.assign(new Error("This contact can't be deleted because it still has linked conversations or appointments."), { status: 409, code: "contact_has_activity" });
    }
    await tx.delete(contacts).where(and(eq(contacts.id, input.contactId), eq(contacts.businessId, input.businessId)));
    await enqueueOutbox(tx, { topic: "realtime.publish", businessId: input.businessId, aggregateType: "contact", aggregateId: input.contactId, dedupeKey: `contact:${input.contactId}:deleted`, payload: { type: "conversation.updated", entityId: input.contactId } });
    return true;
  });
}
