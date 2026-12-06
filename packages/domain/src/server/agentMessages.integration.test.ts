import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { businesses, businessNotifications, calls, contacts, conversations, createDatabaseClient, inboxItems, messages, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { takeMessageForStaff } from "./agentActions";
import { loadMessageResource } from "./publicApi/resources";
import { listOpenVoiceFollowUps } from "./voice";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Agent message integration tests require a dedicated local test database.");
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

/** A business with a browser call in progress, from a caller with no phone or email on record. */
async function seed(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Message test", timezone: "America/Toronto", businessType: "test", telemetryEnabled: false });
  const [caller] = await tx.insert(contacts).values({ businessId }).returning();
  const conversationId = randomUUID();
  await tx.insert(conversations).values({ id: conversationId, businessId, contactId: caller!.id, channel: "voice" });
  const [call] = await tx.insert(calls).values({ businessId, conversationId, contactId: caller!.id, provider: "openai_live", providerCallId: `rtc_${randomUUID()}`, transport: "web_voice", status: "started", startedAt: new Date() }).returning();
  const db = tx as unknown as Database;
  const as = async (role: "lobbystack_worker" | "lobbystack_app") => { await tx.execute(sql.raw(`set local role ${role}`)); };
  const reset = async () => { await tx.execute(sql`reset role`); };
  return { businessId, contactId: caller!.id, conversationId, callId: call!.id, db, as, reset };
}

describe.skipIf(!testUrl)("messages with only an email", () => {
  it("saves a website caller's message with the email on the task, in the call's conversation", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, contactId, conversationId, callId, db, as, reset } = await seed(tx);
      await as("lobbystack_worker");
      // The browser call's request carries no conversation, as when it's missing from the delegation.
      const taken = await takeMessageForStaff({ db }, { businessId, channel: "web_voice", message: "Wants a quote for three locations.", callerName: "Ada", callbackEmail: "ada@example.com", callId });
      expect(taken).toMatchObject({ ok: true });

      await reset();
      const [task] = await tx.select().from(inboxItems).where(eq(inboxItems.id, taken.inboxItemId));
      expect(task).toMatchObject({ kind: "voice_message", relatedCallId: callId, title: "Voice message from Ada" });
      expect(task!.metadata).toMatchObject({ callbackEmail: "ada@example.com", channel: "web_voice" });
      expect(task!.metadata).not.toHaveProperty("callbackPhone");
      expect(task!.body).toContain("Callback email: ada@example.com");

      // The staff note goes in the call's own conversation, not one keyed on a made-up phone.
      const notes = await tx.select({ conversationId: messages.conversationId, body: messages.body }).from(messages).where(eq(messages.businessId, businessId));
      expect(notes).toEqual([{ conversationId, body: "Wants a quote for three locations." }]);
      expect(await tx.select().from(contacts).where(and(eq(contacts.businessId, businessId), eq(contacts.phone, "unknown")))).toEqual([]);
      expect(await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.businessId, businessId))).toEqual([{ id: conversationId }]);
      // The bell lists the message once, opening its call.
      expect(await tx.select({ kind: businessNotifications.kind, key: businessNotifications.dedupeKey, params: businessNotifications.params, href: businessNotifications.href }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId))).toEqual([{ kind: "message_taken", key: `message_taken:${taken.inboxItemId}`, params: { caller: "Ada" }, href: `/inbox?call=${callId}` }]);
      // The caller's contact gets the email it lacked.
      expect((await tx.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, contactId)))[0]).toEqual({ email: "ada@example.com" });

      // The dashboard and the v1 API show it.
      await as("lobbystack_worker");
      const [open, resource] = await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (scoped) => [await listOpenVoiceFollowUps(scoped, businessId), await loadMessageResource(scoped, businessId, taken.inboxItemId)] as const);
      expect(open[0]?.body).toContain("Callback email: ada@example.com");
      expect(resource).toMatchObject({ callback_email: "ada@example.com", callback_phone: null, channel: "web_voice", call_id: callId });
    });
  });

  it("keeps a contact's own email", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, contactId, callId, db, as, reset } = await seed(tx);
      await tx.update(contacts).set({ email: "known@example.com" }).where(eq(contacts.id, contactId));
      await as("lobbystack_worker");
      await takeMessageForStaff({ db }, { businessId, channel: "web_voice", message: "Call me.", callbackEmail: "other@example.com", callId });
      await reset();
      expect((await tx.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, contactId)))[0]).toEqual({ email: "known@example.com" });
    });
  });

  it("creates no conversation for a message with no call, conversation or phone", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, db, as, reset } = await seed(tx);
      await as("lobbystack_worker");
      const taken = await takeMessageForStaff({ db }, { businessId, channel: "web_voice", message: "Send me the price list.", callbackEmail: "ada@example.com" });
      expect(taken).toMatchObject({ ok: true });
      await reset();
      expect(await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.businessId, businessId))).toHaveLength(1);
      expect(await tx.select().from(contacts).where(and(eq(contacts.businessId, businessId), eq(contacts.phone, "unknown")))).toEqual([]);
      expect((await tx.select({ metadata: inboxItems.metadata }).from(inboxItems).where(eq(inboxItems.id, taken.inboxItemId)))[0]!.metadata).toMatchObject({ callbackEmail: "ada@example.com" });
      // With no call or conversation, the bell item opens Home, which lists messages.
      expect(await tx.select({ params: businessNotifications.params, href: businessNotifications.href }).from(businessNotifications).where(eq(businessNotifications.businessId, businessId))).toEqual([{ params: { caller: "ada@example.com" }, href: null }]);
    });
  });
});
