import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { afterAll, describe, expect, it } from "vitest";
import { agents, businessHours, businessMemberships, businesses, calls, contacts, conversations, createDatabaseClient, notifications, services, staff, storageObjects, users, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { createAppointmentChangeVerification } from "./appointmentChanges";
import { bookAppointment, cancelAppointmentForCaller } from "./booking";
import { recordUnansweredQuestion } from "./unansweredQuestions";
import { createVoiceFollowUpTask, getCallDetail, getCallRecording, setTransferState } from "./voice";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Call action integration tests require a dedicated local test database.");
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

const phone = "+14165550142";

/** A business open all day that lets callers cancel by their number and the service, and one phone call from that number. */
async function seed(tx: DatabaseTransaction) {
  const businessId = randomUUID();
  const userId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Javor", timezone: "UTC", businessType: "test", telemetryEnabled: false, deploymentMode: "self_hosted_standard" });
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
  await tx.insert(businessMemberships).values({ businessId, userId, role: "scheduler" });
  await tx.insert(agents).values({ businessId, isDefault: true, greeting: "Hi", tone: "warm", bookingPolicy: "Book", transferMode: "never", bookingMode: "instant", appointmentChangePolicy: { enabled: true, verificationMode: "phone_match_and_facts", allowCancel: true, allowReschedule: true } });
  await tx.insert(staff).values({ businessId, name: "Sam", timezone: "UTC" });
  const [service] = await tx.insert(services).values({ businessId, name: "Cut", slug: "cut", durationMinutes: 30 }).returning();
  await tx.insert(businessHours).values(Array.from({ length: 7 }, (_, dayOfWeek) => ({ businessId, dayOfWeek, openMinutes: 0, closeMinutes: 1439 })));
  const [contact] = await tx.insert(contacts).values({ businessId, phone, name: "Ada" }).returning();
  const newCall = async () => {
    const [conversation] = await tx.insert(conversations).values({ businessId, contactId: contact!.id, channel: "voice" }).returning();
    return (await tx.insert(calls).values({ businessId, conversationId: conversation!.id, contactId: contact!.id, providerCallId: randomUUID(), transport: "pstn", startedAt: new Date(Date.now() - 120_000), endedAt: new Date() }).returning({ id: calls.id }))[0]!.id;
  };
  const db = tx as unknown as Database;
  const as = async (role: "lobbystack_worker" | "lobbystack_app") => { await tx.execute(sql.raw(`set local role ${role}`)); };
  const asOwner = async () => { await tx.execute(sql`reset role`); };
  let slots = 0;
  const book = async (callId?: string) => {
    await as("lobbystack_worker");
    const startsAt = DateTime.utc().plus({ days: 2 + slots++ }).set({ hour: 12, minute: 0, second: 0, millisecond: 0 }).toISO()!;
    return (await bookAppointment({ db }, { businessId, serviceId: service!.id, startsAt, timezone: "UTC", contactPhone: phone, sourceChannel: "voice", smsConsent: "agreed", ...(callId ? { callId } : {}) })).appointmentId;
  };
  const callerCancel = async (appointmentId: string, callId: string) => {
    await as("lobbystack_worker");
    const verification = await createAppointmentChangeVerification({ db }, { businessId, callerPhone: phone, action: "cancel", appointmentId, serviceName: "Cut" });
    return await cancelAppointmentForCaller({ db }, { businessId, appointmentId, callerPhone: phone, verificationId: verification!.verificationId, callId });
  };
  const detail = async (callId: string) => {
    await as("lobbystack_app");
    const result = await getCallDetail({ db }, { userId, businessId, callId });
    await asOwner();
    return result!;
  };
  return { businessId, userId, db, as, asOwner, newCall, book, callerCancel, detail };
}

describe.skipIf(!testUrl)("what the agent did on a call", () => {
  it("lists the booking, the cancellation, the message, the question, the texts and the transfer, each with its record", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, db, as, asOwner, newCall, book, callerCancel, detail } = await seed(tx);
      const earlier = await book();
      const callId = await newCall();
      const booked = await book(callId);
      expect(await callerCancel(earlier, callId)).not.toBeNull();
      await as("lobbystack_worker");
      const message = await createVoiceFollowUpTask({ db }, { businessId, callId, callerName: "Ada", callbackPhone: phone, message: "Call me back about parking." });
      await recordUnansweredQuestion({ db }, { businessId, callId, channel: "voice", question: "Do you have parking?" });
      await setTransferState({ db }, { businessId, callId, transferState: "completed" });
      // The booking's confirmation went out; the cancellation's is still waiting for the call to end.
      await asOwner();
      await tx.update(notifications).set({ status: "sent" }).where(and(eq(notifications.relatedId, booked), eq(notifications.kind, "booking_confirmation")));

      const result = await detail(callId);
      expect(result.outcome).toMatchObject({ kind: "booked", serviceName: "Cut" });
      const kinds = result.actions.map((action) => action.kind === "appointment" ? `appointment:${action.change}` : action.kind);
      // One transaction gives the rows written by the database the same time, so only the transfer's place is fixed.
      expect([...kinds].sort()).toEqual(["appointment:booked", "appointment:cancelled", "message", "question", "text", "transfer"]);
      // A text follows the change that sent it, though both were written together.
      expect(kinds.indexOf("text")).toBe(kinds.indexOf("appointment:booked") + 1);
      expect(result.actions.find((action) => action.kind === "appointment" && action.change === "booked")).toMatchObject({ serviceName: "Cut", appointment: { id: booked, status: "confirmed", serviceName: "Cut" } });
      expect(result.actions.find((action) => action.kind === "appointment" && action.change === "cancelled")).toMatchObject({ appointment: { id: earlier, status: "canceled" } });
      expect(result.actions.find((action) => action.kind === "message")).toMatchObject({ inboxItemId: message.inboxItemId, status: "open" });
      expect(result.actions.find((action) => action.kind === "question")).toMatchObject({ question: "Do you have parking?", status: "open" });
      expect(result.actions.find((action) => action.kind === "text")).toMatchObject({ text: "booking_confirmation", status: "sent", appointmentId: booked });
      expect(result.actions.at(-1)).toEqual({ kind: "transfer", at: null, result: "connected" });
    });
  });

  it("lists nothing for a call where the agent did nothing, and leaves another call's booking out", async () => {
    await rollbackTest(async (tx) => {
      const { newCall, book, detail } = await seed(tx);
      const quiet = await newCall();
      await book(await newCall());
      const result = await detail(quiet);
      expect(result.actions).toEqual([]);
      expect(result.outcome).toEqual({ kind: "none" });
      expect(result.summary).toBeNull();
    });
  });

  it("reads a call's bell items and codes through their indexes, not by scanning the business's rows", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, newCall } = await seed(tx);
      const callId = await newCall();
      // Rows for 3,000 other calls of the same business; foreign keys are off for the fixture only.
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into business_notifications (business_id, kind, category, dedupe_key, href)
        select ${businessId}, 'appointment_booked', 'update', 'appointment_booked:' || gen_random_uuid(), '/inbox?call=' || gen_random_uuid() from generate_series(1, 3000)`);
      await tx.execute(sql`insert into appointment_change_verifications (business_id, appointment_id, contact_id, caller_phone, action, expires_at, call_id, otp_send_count)
        select ${businessId}, gen_random_uuid(), gen_random_uuid(), ${phone}, 'cancel', now(), gen_random_uuid(), 1 from generate_series(1, 3000)`);
      await tx.execute(sql`set local session_replication_role = origin`);
      await tx.execute(sql`analyze business_notifications, appointment_change_verifications`);
      const plan = async (statement: ReturnType<typeof sql>) => JSON.stringify((await tx.execute<{ "QUERY PLAN": unknown }>(sql`explain (format json) ${statement}`)).rows[0]!["QUERY PLAN"]);
      // The statements loadCallActionsInTransaction runs.
      const bell = await plan(sql`select dedupe_key, params, created_at from business_notifications where business_id = ${businessId} and kind in ('appointment_booked', 'appointment_changed') and href = ${`/inbox?call=${callId}`}`);
      const codes = await plan(sql`select created_at, otp_send_count from appointment_change_verifications where business_id = ${businessId} and call_id = ${callId} and otp_send_count > 0`);
      expect(bell).toContain("business_notifications_business_href_idx");
      expect(codes).toContain("appointment_verifications_call_idx");
    });
  });
});

describe.skipIf(!testUrl)("a call's recording", () => {
  it("reads the recording's state without loading the rest of the call, and nothing for another business's call", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, userId, db, as, asOwner, newCall } = await seed(tx);
      const other = await seed(tx);
      const callId = await newCall();
      const [object] = await tx.insert(storageObjects).values({ businessId, objectKey: `recordings/${callId}.wav`, purpose: "call_recording", fileName: "call.wav", contentType: "audio/wav", status: "ready" }).returning({ id: storageObjects.id });
      await tx.update(calls).set({ recordingObjectId: object!.id }).where(eq(calls.id, callId));
      const quiet = await newCall();
      await as("lobbystack_app");
      expect(await getCallRecording({ db }, { userId, businessId, callId })).toEqual({ state: "available", objectId: object!.id, contentType: "audio/wav" });
      expect(await getCallRecording({ db }, { userId, businessId, callId: quiet })).toEqual({ state: "missing" });
      expect(await getCallRecording({ db }, { userId: other.userId, businessId: other.businessId, callId })).toBeNull();
      await asOwner();
    });
  });
});
