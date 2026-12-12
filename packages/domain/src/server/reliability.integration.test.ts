import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { agents, businessHours, calls, numberRegistrations, conversations, knowledgeChunks, knowledgeDocuments, knowledgeSnippets, messages, storageObjects, transcripts, websiteIngestionJobs } from "@lobbystack/db";
import { affiliateCommissions, affiliatePayoutItems, affiliateProfiles, billingAccounts, billingTransactions, billingUsageEvents, billingUsageMonths, appointments, auditLogs, businessMemberships, contacts, productEvents, providerEvents, services, staff, users, businesses, notifications, outboxMessages, withBusinessTransaction, claimOutboxBatch, createDatabaseClient, enqueueOutbox, markOutboxFailed, listReembedBusinesses, listSchedulerBusinesses, listSummaryBackfillBusinesses, markOutboxPublished, prunePublishedOutbox, sessions, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { generateAffiliatePayoutRun } from "./affiliates";
import { getBillingUsageStatus, getWebVoiceBillingAllowance, getWidgetChatAllowance, reconcileBillingProviderEvent } from "./billing";
import { periodKeyFor } from "./usage";
import { DASHBOARD_TEST_CALL_WIDGET_ID } from "@lobbystack/shared";
import { currentWebsiteIngestion } from "./activation";
import { createBusiness } from "./tenancy";
import { bookAppointment, cancelAppointment } from "./booking";
import { appendMessage } from "./conversations";
import { receiveInboundSms } from "./sms";
import { runPrivacyRetentionSweep } from "./privacy";
import { EXPIRED_UPLOAD_STATUS, deleteExpiredObjectsForBusiness, pendingUploadTarget, persistCallRecording } from "./storage";
import { completeCall, upsertTranscript } from "./voice";
import { chunkText, indexDocumentText } from "./knowledge";
import { loadBusinessProfileInput, PROFILE_FINGERPRINT_PREFIX, PROFILE_SOURCE_TOKENS, saveGeneratedBusinessProfile } from "./businessProfile";
import { countKnowledgeTokens } from "../knowledgeRanking";
import { loadBusinessHoursInput, markBusinessHoursChecked, saveGeneratedBusinessHours } from "./businessHours";
import { replaceBusinessHoursInTransaction } from "./catalog";
import { claimNotificationDelivery, rescheduleAppointmentReminderInTransaction, transitionProcessingNotification } from "./notifications";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Reliability integration tests require a dedicated local test database.");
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

describe.skipIf(!testUrl)("reliability against dedicated PostgreSQL roles", () => {
  it("creates concurrent same-name businesses without partial records", async () => {
    const ids = [randomUUID(), randomUUID()];
    const name = `Concurrent ${randomUUID()}`;
    await client!.db.insert(users).values(ids.map(id => ({ id, email: `${id}@example.invalid`, normalizedEmail: `${id}@example.invalid` })));
    try {
      const results = await Promise.allSettled(ids.map(userId => client!.db.transaction(async tx => {
        await tx.execute(sql`set local role lobbystack_app`);
        return createBusiness({ db: tx as unknown as Database }, { userId, name, timezone: "UTC", businessType: "test" });
      })));
      expect(results.every(result => result.status === "fulfilled")).toBe(true);
      const rows = await client!.db.select({ slug: businesses.slug }).from(businesses).where(eq(businesses.name, name));
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map(row => row.slug)).size).toBe(2);
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.name, name));
      for (const id of ids) await client!.db.delete(users).where(eq(users.id, id));
    }
  });

  it("rolls back business creation when the membership insert fails", async () => {
    const name = `Rollback ${randomUUID()}`;
    await expect(client!.db.transaction(async tx => {
      await tx.execute(sql`set local role lobbystack_app`);
      return createBusiness({ db: tx as unknown as Database }, { userId: randomUUID(), name, timezone: "UTC", businessType: "test" });
    })).rejects.toThrow();
    expect(await client!.db.select({ id: businesses.id }).from(businesses).where(eq(businesses.name, name))).toHaveLength(0);
  });
  it("creates businesses with colliding names under the app role", async () => {
    await rollbackTest(async tx => {
      const userIds = [randomUUID(), randomUUID()];
      await tx.insert(users).values(userIds.map(id => ({ id, email: `${id}@example.invalid`, normalizedEmail: `${id}@example.invalid` })));
      await tx.execute(sql`set local role lobbystack_app`);
      const name = `Café ${randomUUID()}`;
      const first = await createBusiness({ db: tx as unknown as Database }, { userId: userIds[0]!, name, timezone: "UTC", businessType: "test" });
      const second = await createBusiness({ db: tx as unknown as Database }, { userId: userIds[1]!, name: name.replace("Café", "Cafe"), timezone: "UTC", businessType: "test" });
      expect(first.businessId).not.toBe(second.businessId);
      for (const shortName of ["a", "你好"]) {
        await createBusiness({ db: tx as unknown as Database }, { userId: userIds[0]!, name: shortName, timezone: "UTC", businessType: "test" });
      }
      await tx.execute(sql`reset role`);
      const rows = await tx.select({ slug: businesses.slug, name: businesses.name }).from(businesses).where(sql`${businesses.id} in (${first.businessId}::uuid, ${second.businessId}::uuid)`);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map(row => row.slug)).size).toBe(2);
      expect(rows.map(row => row.name)).toContain(name);
    });
  });
  it("allows only one overlapping booking after two connections wait on the same staff lock", async () => {
    const businessId = randomUUID();
    const blocker = await client!.pool.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const employeeId = randomUUID();
      const serviceId = randomUUID();
      await client!.db.transaction(async (tx) => {
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Concurrent booking test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
        await tx.insert(staff).values({ id: employeeId, businessId, name: "Test", timezone: "UTC" });
        await tx.insert(services).values({ id: serviceId, businessId, name: "Test", slug: "test", durationMinutes: 30 });
        await tx.insert(businessHours).values(Array.from({ length: 7 }, (_, dayOfWeek) => ({ businessId, dayOfWeek, openMinutes: 0, closeMinutes: 1440 })));
      });
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [employeeId]);
      pending = Promise.allSettled(["12:00", "12:15"].map((time, index) => client!.db.transaction(async (tx) => {
        await tx.execute(sql`set local role lobbystack_worker`);
        return bookAppointment({ db: tx as unknown as Database }, { businessId, serviceId, preferredStaffId: employeeId, startsAt: `2030-01-01T${time}:00Z`, timezone: "UTC", contactPhone: `+1555555010${index}`, sourceChannel: "voice" });
      })));
      // Both requests must actually reach PostgreSQL before releasing the barrier.
      await vi.waitFor(async () => {
        // Count only this blocker's waiters: other test files run their own lock races in parallel.
        const result = await blocker.query("select count(*)::int as waiting from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))");
        expect(result.rows[0].waiting).toBe(2);
      }, { timeout: 3000 });
      await blocker.query("rollback");
      const results = await pending;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason.message).toBe("No staff member is available for this service.");
      expect(await client!.db.select().from(appointments).where(eq(appointments.businessId, businessId))).toHaveLength(1);
      expect(await client!.db.select().from(contacts).where(eq(contacts.businessId, businessId))).toHaveLength(1);
      expect(await client!.db.select().from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "calendar.syncAppointment")))).toHaveLength(1);
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await pending;
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("keeps a text from a new number while another webhook is still creating its contact", async () => {
    // Two texts from a new number arrive together. The second webhook's contact
    // insert waits on the first one's uncommitted row, then must reuse it
    // instead of failing on the unique phone index and losing the text.
    const businessId = randomUUID();
    const phone = "+15555550142";
    const blocker = await client!.pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Inbound SMS race test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      await blocker.query("begin");
      const firstContact = (await blocker.query<{ id: string; pid: number }>("insert into contacts (business_id, phone) values ($1, $2) returning id, pg_backend_pid() as pid", [businessId, phone])).rows[0]!;
      pending = client!.db.transaction(async (tx) => {
        await tx.execute(sql`set local role lobbystack_worker`);
        return await receiveInboundSms({ db: tx as unknown as Database }, { businessId, providerMessageId: `SM${randomUUID()}`, from: phone, to: "+15555550100", body: "Can I book Friday at 3?", payload: {} });
      });
      await vi.waitFor(async () => {
        const result = await client!.pool.query("select count(*)::int as waiting from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [firstContact.pid]);
        expect(result.rows[0].waiting).toBe(1);
      }, { timeout: 3000 });
      await blocker.query("commit");
      await expect(pending).resolves.toMatchObject({ duplicate: false, messageId: expect.any(String) });
      const saved = await client!.db.select({ contactId: conversations.contactId }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(messages.businessId, businessId));
      expect(saved).toEqual([{ contactId: firstContact.id }]);
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await pending?.catch(() => undefined);
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("certifies gated message/media scrubbing and transcript expiry under worker RLS", async () => {
    vi.stubEnv("CONTENT_RETENTION_ENABLED", "false");
    vi.stubEnv("CONTENT_RETENTION_POLICY_JSON", JSON.stringify({ approvalId: "synthetic-local-test-only", categories: { messages: 2, transcripts: 3 }, messageMedia: "scrub_with_body" }));
    try {
      await rollbackTest(async (tx) => {
        const businessId = randomUUID();
        const conversationId = randomUUID();
        const callId = randomUUID();
        const now = new Date();
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Retention test", timezone: "UTC", businessType: "test" });
        await tx.insert(conversations).values({ id: conversationId, businessId, channel: "voice" });
        await tx.insert(calls).values({ id: callId, businessId, conversationId, providerCallId: randomUUID(), transport: "web", status: "completed", startedAt: now });
        const [expired] = await tx.insert(messages).values({ businessId, conversationId, direction: "inbound", channel: "sms", body: "expired", media: [{ url: "https://example.invalid/test" }], contentExpiresAt: new Date(0) }).returning();
        await tx.insert(transcripts).values([
          { businessId, callId, sequence: 1, speaker: "caller", text: "expired", expiresAt: new Date(0) },
          { businessId, callId, sequence: 2, speaker: "caller", text: "retained", expiresAt: new Date(now.getTime() + 86400000) },
        ]);
        await tx.execute(sql`set local role lobbystack_worker`);
        const context = { db: tx as unknown as Database };
        expect(await runPrivacyRetentionSweep(context, { businessId, now })).toMatchObject({ scrubbedMessages: 0, deletedTranscripts: 0 });
        vi.stubEnv("CONTENT_RETENTION_ENABLED", "true");
        expect(await runPrivacyRetentionSweep(context, { businessId, now })).toMatchObject({ scrubbedMessages: 1, deletedTranscripts: 1 });
        expect(await runPrivacyRetentionSweep(context, { businessId, now })).toMatchObject({ scrubbedMessages: 0, deletedTranscripts: 0 });
        await withBusinessTransaction(context.db, { businessId, actorType: "worker" }, async (workerTx) => {
          const [message] = await workerTx.select().from(messages).where(eq(messages.id, expired!.id));
          expect(message).toMatchObject({ body: "[content expired]", media: null, contentExpiresAt: null });
          const remaining = await workerTx.select().from(transcripts).where(eq(transcripts.callId, callId));
          expect(remaining.map((row) => row.text)).toEqual(["retained"]);
        });
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("expires content by business plan under worker RLS and sweeps only due rows", async () => {
    await rollbackTest(async (tx) => {
      const freeBusinessId = randomUUID();
      const paidBusinessId = randomUUID();
      const freeConversationId = randomUUID();
      const paidConversationId = randomUUID();
      const freeCallId = randomUUID();
      const paidCallId = randomUUID();
      await tx.insert(businesses).values([
        { id: freeBusinessId, slug: freeBusinessId, name: "Free retention", timezone: "UTC", businessType: "test", deploymentMode: "cloud" },
        { id: paidBusinessId, slug: paidBusinessId, name: "Paid retention", timezone: "UTC", businessType: "test", deploymentMode: "cloud" },
      ]);
      await tx.insert(billingAccounts).values({ businessId: paidBusinessId, billingKey: `business:${paidBusinessId}`, plan: "starter", subscriptionState: "active" });
      await tx.insert(conversations).values([
        { id: freeConversationId, businessId: freeBusinessId, channel: "voice" },
        { id: paidConversationId, businessId: paidBusinessId, channel: "voice" },
      ]);
      await tx.insert(calls).values([
        { id: freeCallId, businessId: freeBusinessId, conversationId: freeConversationId, providerCallId: randomUUID(), transport: "web", status: "completed", startedAt: new Date() },
        { id: paidCallId, businessId: paidBusinessId, conversationId: paidConversationId, providerCallId: randomUUID(), transport: "web", status: "completed", startedAt: new Date() },
      ]);
      // An expired free transcript prepared before switching to the worker role.
      await tx.insert(transcripts).values({ businessId: freeBusinessId, callId: freeCallId, sequence: 2, speaker: "caller", text: "expired free", expiresAt: new Date(0) });
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      const daysBetween = (later: Date, earlier: Date) => Math.round((later.getTime() - earlier.getTime()) / 86_400_000);

      await appendMessage({ db }, { businessId: freeBusinessId, conversationId: freeConversationId, body: "free inbound", direction: "inbound", channel: "sms" });
      await upsertTranscript({ db }, { businessId: freeBusinessId, callId: freeCallId, sequence: 1, speaker: "caller", text: "free transcript", final: false });
      await appendMessage({ db }, { businessId: paidBusinessId, conversationId: paidConversationId, body: "paid inbound", direction: "inbound", channel: "sms" });
      await upsertTranscript({ db }, { businessId: paidBusinessId, callId: paidCallId, sequence: 1, speaker: "caller", text: "paid transcript", final: false });

      await withBusinessTransaction(db, { businessId: freeBusinessId, actorType: "worker" }, async (workerTx) => {
        const [freeMessage] = await workerTx.select({ createdAt: messages.createdAt, contentExpiresAt: messages.contentExpiresAt }).from(messages).where(eq(messages.businessId, freeBusinessId));
        const [freeTranscript] = await workerTx.select({ createdAt: transcripts.createdAt, expiresAt: transcripts.expiresAt }).from(transcripts).where(and(eq(transcripts.businessId, freeBusinessId), eq(transcripts.sequence, 1)));
        expect(daysBetween(freeMessage!.contentExpiresAt!, freeMessage!.createdAt)).toBe(30);
        expect(daysBetween(freeTranscript!.expiresAt!, freeTranscript!.createdAt)).toBe(30);
      });
      await withBusinessTransaction(db, { businessId: paidBusinessId, actorType: "worker" }, async (workerTx) => {
        const [paidMessage] = await workerTx.select({ createdAt: messages.createdAt, contentExpiresAt: messages.contentExpiresAt }).from(messages).where(eq(messages.businessId, paidBusinessId));
        const [paidTranscript] = await workerTx.select({ createdAt: transcripts.createdAt, expiresAt: transcripts.expiresAt }).from(transcripts).where(eq(transcripts.businessId, paidBusinessId));
        expect(daysBetween(paidMessage!.contentExpiresAt!, paidMessage!.createdAt)).toBe(365);
        expect(daysBetween(paidTranscript!.expiresAt!, paidTranscript!.createdAt)).toBe(90);
      });

      // A paid 90-day transcript must not be swept early; the expired free one is removed.
      expect(await runPrivacyRetentionSweep({ db }, { businessId: paidBusinessId })).toMatchObject({ deletedTranscripts: 0 });
      expect(await runPrivacyRetentionSweep({ db }, { businessId: freeBusinessId })).toMatchObject({ deletedTranscripts: 1 });
    });
  });

  it("fails a document whose text would pass the plan's knowledge limit, counting text rather than files", async () => {
    await rollbackTest(async (tx) => {
      const [freeBusinessId, starterBusinessId] = [randomUUID(), randomUUID()];
      await tx.insert(businesses).values([
        { id: freeBusinessId, slug: freeBusinessId, name: "Free knowledge", timezone: "UTC", businessType: "test", deploymentMode: "cloud" },
        { id: starterBusinessId, slug: starterBusinessId, name: "Starter knowledge", timezone: "UTC", businessType: "test", deploymentMode: "cloud" },
      ]);
      await tx.insert(billingAccounts).values({ businessId: starterBusinessId, billingKey: `business:${starterBusinessId}`, plan: "starter", subscriptionState: "active" });
      // Each business already holds 1,040,000 bytes of indexed text, just under Free's 1 MB.
      const existing = { [freeBusinessId]: randomUUID(), [starterBusinessId]: randomUUID() };
      const incoming = { [freeBusinessId]: randomUUID(), [starterBusinessId]: randomUUID() };
      for (const businessId of [freeBusinessId, starterBusinessId]) {
        await tx.insert(knowledgeDocuments).values([
          { id: existing[businessId]!, businessId, sourceType: "text", title: "Existing", status: "indexed" },
          { id: incoming[businessId]!, businessId, sourceType: "text", title: "Incoming", status: "processing" },
        ]);
        await tx.insert(knowledgeChunks).values({ businessId, documentId: existing[businessId]!, sequence: 0, content: "x".repeat(1_040_000), contentHash: "existing" });
      }
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      const text = "Parking is behind the building. ".repeat(500);
      const embeddings = chunkText(text).map(() => Array.from({ length: 1536 }, () => 0.01));

      expect(await indexDocumentText({ db }, { businessId: freeBusinessId, documentId: incoming[freeBusinessId]!, text, embeddings })).toEqual({ chunkCount: 0 });
      expect(await indexDocumentText({ db }, { businessId: starterBusinessId, documentId: incoming[starterBusinessId]!, text, embeddings })).toEqual({ chunkCount: embeddings.length });

      await withBusinessTransaction(db, { businessId: freeBusinessId, actorType: "worker" }, async (workerTx) => {
        const [document] = await workerTx.select({ status: knowledgeDocuments.status, error: knowledgeDocuments.error }).from(knowledgeDocuments).where(eq(knowledgeDocuments.id, incoming[freeBusinessId]!));
        expect(document).toEqual({ status: "error", error: "Knowledge storage limit reached. 1 MB of text is included on this plan." });
        expect(await workerTx.select({ id: knowledgeChunks.id }).from(knowledgeChunks).where(eq(knowledgeChunks.documentId, incoming[freeBusinessId]!))).toEqual([]);
      });
    });
  });

  it("loads a business's knowledge for its profile by type, whole pages first, and keeps a summary a person wrote as an entry", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Maple Family Clinic", timezone: "UTC", businessType: "test", deploymentMode: "cloud" });
      await tx.insert(agents).values({ businessId, isDefault: true, greeting: "Hi", tone: "warm", bookingPolicy: "Confirm first.", transferMode: "never" });
      const ids = { blog: randomUUID(), home: randomUUID(), pricing: randomUUID(), french: randomUUID(), upload: randomUUID(), other: randomUUID(), pending: randomUUID() };
      // The blog post is the oldest, and the pricing page the newest of the website's.
      const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
      await tx.insert(knowledgeDocuments).values([
        { id: ids.blog, businessId, sourceType: "website", title: "Competitor prices compared", sourceUrl: "https://maple.example/blog/competitor-prices", status: "indexed", createdAt: at(0) },
        { id: ids.home, businessId, sourceType: "website", title: "Home", sourceUrl: "https://maple.example/", status: "indexed", createdAt: at(1) },
        { id: ids.other, businessId, sourceType: "website", title: "Our team", sourceUrl: "https://maple.example/team", status: "indexed", createdAt: at(2) },
        { id: ids.french, businessId, sourceType: "website", title: "Tarifs", sourceUrl: "https://maple.example/fr/tarifs", status: "indexed", createdAt: at(3) },
        { id: ids.pricing, businessId, sourceType: "website", title: "Pricing", sourceUrl: "https://maple.example/pricing", status: "indexed", createdAt: at(4) },
        { id: ids.upload, businessId, sourceType: "upload", title: "Brochure", status: "indexed", createdAt: at(5) },
        { id: ids.pending, businessId, sourceType: "upload", title: "Draft", status: "processing", createdAt: at(6) },
      ]);
      await tx.insert(knowledgeChunks).values([
        { businessId, documentId: ids.blog, sequence: 0, content: "Other clinics charge $200.", contentHash: "a" },
        { businessId, documentId: ids.home, sequence: 0, content: "A family practice in Toronto.", contentHash: "b" },
        { businessId, documentId: ids.home, sequence: 1, content: "Walk-ins welcome.", contentHash: "c" },
        { businessId, documentId: ids.other, sequence: 0, content: "Dr. Lee leads the team.", contentHash: "d" },
        { businessId, documentId: ids.french, sequence: 0, content: "Un examen coûte 80 $.", contentHash: "e" },
        // A whole page, past the first two parts the summary used to read.
        { businessId, documentId: ids.pricing, sequence: 0, content: "A checkup costs $80.", contentHash: "f" },
        { businessId, documentId: ids.pricing, sequence: 1, content: "A vaccination costs $40.", contentHash: "g" },
        { businessId, documentId: ids.pricing, sequence: 2, content: "Family plans cost $30 a month.", contentHash: "h" },
        { businessId, documentId: ids.upload, sequence: 0, content: "We bill insurers directly.", contentHash: "i" },
        { businessId, documentId: ids.pending, sequence: 0, content: "Not indexed yet.", contentHash: "j" },
      ]);
      await tx.insert(knowledgeSnippets).values([
        { businessId, title: "Parking", content: "Free parking behind the building.", priority: 0 },
        { businessId, title: "Services", content: "Checkups and vaccinations.", priority: 5 },
      ]);
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;

      const input = await loadBusinessProfileInput({ db }, { businessId });
      expect(input).toMatchObject({ businessName: "Maple Family Clinic", profileSource: "placeholder", currentFingerprint: null });
      expect(input?.sources).toEqual([
        { title: "Services", text: "Checkups and vaccinations." },
        { title: "Parking", text: "Free parking behind the building." },
        { title: "Pricing", text: "A checkup costs $80.\nA vaccination costs $40.\nFamily plans cost $30 a month." },
        { title: "Home", text: "A family practice in Toronto.\nWalk-ins welcome." },
        { title: "Brochure", text: "We bill insurers directly." },
        { title: "Our team", text: "Dr. Lee leads the team." },
      ]);

      // The fingerprint says which profile format wrote it, and fits its column.
      expect(input!.fingerprint).toMatch(new RegExp(`^${PROFILE_FINGERPRINT_PREFIX}[0-9a-f]+$`));
      expect(input!.fingerprint).toHaveLength(64);
      expect(await saveGeneratedBusinessProfile({ db }, { businessId, profile: "Maple Family Clinic is a family practice in Toronto.\nA checkup costs $80.", fingerprint: input!.fingerprint })).toBe(true);
      expect(await loadBusinessProfileInput({ db }, { businessId })).toMatchObject({ profileSource: "generated", currentFingerprint: input!.fingerprint });

      // The previous release, while it drains, can still save a summary a person wrote.
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        await workerTx.update(businesses).set({ summary: "Written by the owner.", summarySource: "operator", defaultLocale: "fr" }).where(eq(businesses.id, businessId));
      });
      expect(await saveGeneratedBusinessProfile({ db }, { businessId, profile: "A new profile.", fingerprint: "other" })).toBe(true);
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        const [business] = await workerTx.select({ summary: businesses.summary, summarySource: businesses.summarySource }).from(businesses).where(eq(businesses.id, businessId));
        expect(business).toEqual({ summary: "A new profile.", summarySource: "generated" });
        expect(await workerTx.select({ title: knowledgeSnippets.title, content: knowledgeSnippets.content, agentId: knowledgeSnippets.agentId }).from(knowledgeSnippets).where(and(eq(knowledgeSnippets.businessId, businessId), eq(knowledgeSnippets.title, "Résumé de l'entreprise")))).toEqual([{ title: "Résumé de l'entreprise", content: "Written by the owner.", agentId: null }]);
      });
    });
  });

  it("stops reading the profile's sources at its token budget", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Budget", timezone: "UTC", businessType: "test", deploymentMode: "cloud" });
      const pages = Array.from({ length: 30 }, (_, index) => ({ id: randomUUID(), index }));
      await tx.insert(knowledgeDocuments).values(pages.map((page) => ({ id: page.id, businessId, sourceType: "website", title: `Service ${page.index}`, sourceUrl: `https://budget.example/services/${page.index}`, status: "indexed", createdAt: new Date(Date.UTC(2026, 0, 1, 0, page.index)) })));
      const paragraph = "We offer this service across the city with careful, well-trained staff. ".repeat(60);
      await tx.insert(knowledgeChunks).values(pages.flatMap((page) => [0, 1].map((sequence) => ({ businessId, documentId: page.id, sequence, content: paragraph, contentHash: `${page.index}:${sequence}` }))));
      await tx.execute(sql`set local role lobbystack_worker`);
      const input = await loadBusinessProfileInput({ db: tx as unknown as Database }, { businessId });
      const used = input!.sources.reduce((total, source) => total + countKnowledgeTokens(`${source.title}\n${source.text}\n`), 0);
      expect(used).toBeLessThanOrEqual(PROFILE_SOURCE_TOKENS);
      expect(input!.sources.length).toBeGreaterThan(1);
      expect(input!.sources.length).toBeLessThan(pages.length);
      expect(input!.sources[0]!.title).toBe("Service 0");
    });
  });

  it("fills opening hours from the knowledge under worker RLS and never replaces hours a person set", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Salon Lepota", timezone: "Europe/Belgrade", businessType: "salon", deploymentMode: "cloud" });
      const [contact, pricing] = [randomUUID(), randomUUID()];
      await tx.insert(knowledgeDocuments).values([
        { id: contact, businessId, sourceType: "website", title: "Kontakt", status: "indexed" },
        { id: pricing, businessId, sourceType: "website", title: "Cenovnik", status: "indexed" },
      ]);
      await tx.insert(knowledgeChunks).values([
        { businessId, documentId: contact, sequence: 0, content: "Dobrodošli u Salon Lepota.", contentHash: "a" },
        { businessId, documentId: contact, sequence: 3, content: "Radno vreme: Pon-Pet 09-12h i 13-20h, Sub 09-15h.", contentHash: "b" },
        { businessId, documentId: pricing, sequence: 0, content: "Šišanje 1200, farbanje 4500.", contentHash: "c" },
      ]);
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;

      const input = await loadBusinessHoursInput({ db }, { businessId });
      expect(input).toMatchObject({ businessName: "Salon Lepota", hoursSource: "none", existingWindows: 0, currentFingerprint: null });
      expect(input?.sources).toEqual([{ title: "Kontakt", text: "Radno vreme: Pon-Pet 09-12h i 13-20h, Sub 09-15h." }]);

      // A split day saves as two rows on the same weekday.
      const generated = [1, 2, 3, 4, 5].flatMap((dayOfWeek) => [{ dayOfWeek, openMinutes: 540, closeMinutes: 720 }, { dayOfWeek, openMinutes: 780, closeMinutes: 1200 }]);
      expect(await saveGeneratedBusinessHours({ db }, { businessId, hours: generated, fingerprint: input!.fingerprint })).toBe(true);
      expect(await loadBusinessHoursInput({ db }, { businessId })).toMatchObject({ hoursSource: "generated", existingWindows: 10, currentFingerprint: input!.fingerprint });

      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        await replaceBusinessHoursInTransaction(workerTx, { businessId, hours: [{ dayOfWeek: 1, openMinutes: 600, closeMinutes: 1080 }] });
      });
      expect(await saveGeneratedBusinessHours({ db }, { businessId, hours: generated, fingerprint: "other" })).toBe(false);
      await markBusinessHoursChecked({ db }, { businessId, fingerprint: "other" });
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        const rows = await workerTx.select({ dayOfWeek: businessHours.dayOfWeek, openMinutes: businessHours.openMinutes }).from(businessHours).where(eq(businessHours.businessId, businessId));
        expect(rows).toEqual([{ dayOfWeek: 1, openMinutes: 600 }]);
        const [business] = await workerTx.select({ hoursSource: businesses.hoursSource, hoursFingerprint: businesses.hoursFingerprint }).from(businesses).where(eq(businesses.id, businessId));
        expect(business).toEqual({ hoursSource: "operator", hoursFingerprint: input!.fingerprint });
      });
    });
  });

  it("sets a plan-based recording retention window under worker RLS", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const conversationId = randomUUID();
      const callId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Recording retention", timezone: "UTC", businessType: "test", deploymentMode: "cloud" });
      await tx.insert(conversations).values({ id: conversationId, businessId, channel: "voice" });
      await tx.insert(calls).values({ id: callId, businessId, conversationId, providerCallId: randomUUID(), transport: "voice", status: "completed", startedAt: new Date() });
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      const storage = {
        createUpload: async () => ({ url: "https://example.invalid" }),
        headObject: async () => null,
        deleteObject: async () => undefined,
        createDownloadUrl: async () => "https://example.invalid",
        putObject: async () => undefined,
      };
      await persistCallRecording({ db }, { businessId, callId, contentType: "audio/wav", body: new Uint8Array([1, 2, 3]) }, storage);
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        const [object] = await workerTx.select({ createdAt: storageObjects.createdAt, retentionUntil: storageObjects.retentionUntil, purpose: storageObjects.purpose }).from(storageObjects).where(and(eq(storageObjects.businessId, businessId), eq(storageObjects.purpose, "recording")));
        expect(object).toMatchObject({ purpose: "recording" });
        expect(Math.round((object!.retentionUntil!.getTime() - object!.createdAt.getTime()) / 86_400_000)).toBe(30);
      });
    });
  });

  it("does not repeat operator cancellation revision, audit, or outbox effects", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const userId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Reliability test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
      await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner" });
      const [contact] = await tx.insert(contacts).values({ businessId }).returning();
      const [employee] = await tx.insert(staff).values({ businessId, name: "Test", timezone: "UTC" }).returning();
      const [service] = await tx.insert(services).values({ businessId, name: "Test", slug: "test", durationMinutes: 30 }).returning();
      const [appointment] = await tx.insert(appointments).values({ businessId, contactId: contact!.id, staffId: employee!.id, serviceId: service!.id, startsAt: new Date("2030-01-01T12:00:00Z"), endsAt: new Date("2030-01-01T12:30:00Z"), timezone: "UTC", sourceChannel: "operator" }).returning();
      await tx.execute(sql`set local role lobbystack_app`);
      const db = tx as unknown as Database;
      const input = { businessId, userId, appointmentId: appointment!.id };
      await cancelAppointment({ db }, input);
      await cancelAppointment({ db }, input);
      await withBusinessTransaction(db, { businessId, userId, actorType: "operator" }, async (appTx) => {
        const [current] = await appTx.select().from(appointments).where(eq(appointments.id, appointment!.id));
        expect(current!.revision).toBe(appointment!.revision + 1);
        expect(current!.calendarSyncState).toBe("pending");
        expect(await appTx.select().from(auditLogs).where(and(eq(auditLogs.entityId, appointment!.id), eq(auditLogs.eventType, "appointment_change.canceled")))).toHaveLength(1);
        expect(await appTx.select().from(outboxMessages).where(and(eq(outboxMessages.aggregateId, appointment!.id), eq(outboxMessages.topic, "calendar.syncAppointment")))).toHaveLength(1);
      });
    });
  });

  it("replaces reminders transactionally, leaving queued and processing old identities inert", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const appointmentId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Reliability test", timezone: "UTC", businessType: "test" });
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        const [old] = await workerTx.insert(notifications).values({ businessId, kind: "appointment_reminder", channel: "sms", relatedId: appointmentId, scheduledFor: new Date(0), status: "processing" }).returning();
        const startsAt = new Date(Date.now() + 4 * 86_400_000);
        await rescheduleAppointmentReminderInTransaction(workerTx, { businessId, appointmentId, startsAt, revision: 2 });
        const [current] = await workerTx.select().from(notifications).where(and(eq(notifications.relatedId, appointmentId), eq(notifications.kind, "appointment_reminder")));
        expect(current!.id).not.toBe(old!.id);
        expect(current!.scheduledFor.getTime()).toBe(startsAt.getTime() - 86_400_000);
        const [message] = await workerTx.select().from(outboxMessages).where(eq(outboxMessages.dedupeKey, `notification:${current!.id}:dispatch:2`));
        expect(message!.availableAt).toEqual(current!.scheduledFor);
        expect(await claimNotificationDelivery({ db }, { businessId, notificationId: old!.id })).toBe(false);
        expect(await transitionProcessingNotification({ db }, { businessId, notificationId: old!.id }, "pending")).toBe(false);
        expect(await claimNotificationDelivery({ db }, { businessId, notificationId: current!.id })).toBe(false);
        // Rescheduling inside 24 hours retires the old job without a late reminder.
        await rescheduleAppointmentReminderInTransaction(workerTx, { businessId, appointmentId, startsAt: new Date(Date.now() + 3_600_000), revision: 3 });
        expect(await workerTx.select().from(notifications).where(and(eq(notifications.relatedId, appointmentId), eq(notifications.kind, "appointment_reminder")))).toHaveLength(0);
        expect(await claimNotificationDelivery({ db }, { businessId, notificationId: current!.id })).toBe(false);
      });
    });
  });

  it("preserves a delivered reminder and schedules a fresh one after reschedule", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const appointmentId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Delivered reminder test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        const [delivered] = await workerTx.insert(notifications).values({ businessId, kind: "appointment_reminder", channel: "sms", relatedId: appointmentId, scheduledFor: new Date(0), status: "sent" }).returning();
        const startsAt = new Date(Date.now() + 5 * 86_400_000);
        await rescheduleAppointmentReminderInTransaction(workerTx, { businessId, appointmentId, startsAt, revision: 1 });
        const [preserved] = await workerTx.select().from(notifications).where(eq(notifications.id, delivered!.id));
        // The delivered row keeps its history and status; only its kind changes to free the active-reminder slot.
        expect(preserved!.kind).toBe("appointment_reminder_superseded:1");
        expect(preserved!.status).toBe("sent");
        const [replacement] = await workerTx.select().from(notifications).where(and(eq(notifications.relatedId, appointmentId), eq(notifications.kind, "appointment_reminder")));
        expect(replacement!.id).not.toBe(delivered!.id);
        expect(replacement!.status).toBe("pending");
        expect(replacement!.scheduledFor.getTime()).toBe(startsAt.getTime() - 86_400_000);
      });
    });
  });

  it("fences stale completion and failure after same-dispatcher reclaim", async () => {
    await rollbackTest(async (tx) => {
      await tx.execute(sql`set local role lobbystack_dispatcher`);
      await tx.execute(sql`select set_config('app.actor_type', 'dispatcher', true)`);
      const db = tx as unknown as Database;
      const id = await enqueueOutbox(tx, { topic: "realtime.publish", aggregateType: "test", dedupeKey: randomUUID(), payload: {}, availableAt: new Date("2000-01-01") });
      const earlierId = await enqueueOutbox(tx, { topic: "realtime.publish", aggregateType: "test", dedupeKey: randomUUID(), payload: {}, availableAt: new Date("1999-01-01") });
      const batch = await claimOutboxBatch(db, { dispatcherId: "same", limit: 1000 });
      expect(batch.findIndex((row) => row.id === earlierId)).toBeLessThan(batch.findIndex((row) => row.id === id));
      const first = batch.find((row) => row.id === id)!;
      expect(first).toBeDefined();
      const second = (await claimOutboxBatch(db, { dispatcherId: "same", limit: 1000, lockForMs: -1 })).find((row) => row.id === id)!;
      expect(second.lockedBy).not.toBe(first.lockedBy);
      expect(second.attempts).toBe(first.attempts + 1);
      expect(await markOutboxPublished(db, first)).toBe(false);
      expect(await markOutboxFailed(db, first, new Error("stale"), new Date())).toBe(false);
      const [unchanged] = await tx.select().from(outboxMessages).where(eq(outboxMessages.id, id));
      expect(unchanged!.lockedBy).toBe(second.lockedBy);
      expect(unchanged!.lastError).toBeNull();
      expect(unchanged!.publishedAt).toBeNull();
      expect(await markOutboxPublished(db, second)).toBe(true);
      expect(await markOutboxPublished(db, second)).toBe(false);
    });
  });

  it("prunes old published outbox rows but keeps pending, dead-lettered, recent and onboarding rows", async () => {
    await rollbackTest(async (tx) => {
      await tx.execute(sql`set local role lobbystack_dispatcher`);
      await tx.execute(sql`select set_config('app.actor_type', 'dispatcher', true)`);
      const old = new Date("2000-01-01");
      const row = (topic: string, fields: Partial<typeof outboxMessages.$inferInsert>) => ({ topic, aggregateType: "test", dedupeKey: randomUUID(), payload: {}, ...fields });
      const inserted = await tx.insert(outboxMessages).values([
        row("realtime.publish", { publishedAt: old }),
        row("realtime.publish", { publishedAt: new Date() }),
        row("realtime.publish", { availableAt: old }),
        row("realtime.publish", { deadLetteredAt: old }),
        row("onboarding.sendWelcome", { publishedAt: old }),
        row("onboarding.sendPlanReminder", { publishedAt: old }),
      ]).returning({ id: outboxMessages.id });
      const ids = inserted.map((message) => message.id);
      expect(await prunePublishedOutbox(tx as unknown as Database, { publishedBefore: new Date("2001-01-01"), limit: 1_000_000 })).toBeGreaterThanOrEqual(1);
      const left = new Set((await tx.select({ id: outboxMessages.id }).from(outboxMessages).where(inArray(outboxMessages.id, ids))).map((message) => message.id));
      expect(ids.map((id) => left.has(id))).toEqual([false, true, true, true, true, true]);
    });
  });

  it("lists businesses for the scheduler as active or dormant", async () => {
    await rollbackTest(async (tx) => {
      const days = (count: number) => new Date(Date.now() - count * 24 * 60 * 60_000);
      // Each business gets its own owner, so one owner's sign-in counts for one business.
      const business = async (input: { onboarded: boolean; member?: "active" | "removed" }) => {
        const [businessId, userId] = [randomUUID(), randomUUID()];
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Scheduler listing", timezone: "UTC", businessType: "test", onboardingStage: input.onboarded ? "complete" : "website" });
        await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid` });
        await tx.insert(businessMemberships).values({ businessId, userId, role: "business_owner", status: input.member ?? "active" });
        return { businessId, userId };
      };
      const signIn = (userId: string, at: Date) => tx.insert(sessions).values({ token: randomUUID(), userId, expiresAt: new Date(Date.now() + 86_400_000), createdAt: at, updatedAt: at });
      const call = (businessId: string, at: Date) => tx.insert(calls).values({ businessId, providerCallId: randomUUID(), transport: "pstn", startedAt: at });

      const onboarded = await business({ onboarded: true });
      const memberless = await business({ onboarded: true, member: "removed" });
      const abandoned = await business({ onboarded: false });
      const called = await business({ onboarded: false });
      await call(called.businessId, days(2));
      const messaged = await business({ onboarded: false });
      const [conversation] = await tx.insert(conversations).values({ businessId: messaged.businessId, channel: "web_chat" }).returning({ id: conversations.id });
      await tx.insert(messages).values({ businessId: messaged.businessId, conversationId: conversation!.id, direction: "inbound", channel: "web_chat", body: "Hello" });
      const signedIn = await business({ onboarded: false });
      await signIn(signedIn.userId, days(1));
      const lapsed = await business({ onboarded: false });
      await call(lapsed.businessId, days(40));
      await signIn(lapsed.userId, days(40));
      // A removed member's sign-in doesn't count.
      const removedMember = await business({ onboarded: false, member: "removed" });
      await signIn(removedMember.userId, days(1));
      const expected = new Map<string, boolean>([
        [onboarded.businessId, true],
        [memberless.businessId, false],
        [abandoned.businessId, false],
        [called.businessId, true],
        [messaged.businessId, true],
        [signedIn.businessId, true],
        [lapsed.businessId, false],
        [removedMember.businessId, false],
      ]);

      // The function trusts only the dispatcher's login identity.
      await tx.execute(sql`set local session authorization lobbystack_dispatcher`);
      const listed = await listSchedulerBusinesses(tx as unknown as Database);
      expect(new Map(listed.filter((row) => expected.has(row.id)).map((row) => [row.id, row.active]))).toEqual(expected);
      // The dispatcher no longer reads memberships itself. Each denied query
      // runs in a savepoint, so the fixture transaction carries on.
      // Drizzle wraps the driver error; the PostgreSQL message is on the cause.
      await expect(tx.transaction((inner) => inner.execute(sql`select business_id from public.business_memberships limit 1`))).rejects.toMatchObject({ cause: { message: expect.stringMatching(/permission denied/) } });
      await tx.execute(sql`reset session authorization`);
      await tx.execute(sql`set local session authorization lobbystack_worker`);
      await expect(withBusinessTransaction(tx as unknown as Database, { actorType: "worker" }, (inner) => inner.execute(sql`select * from app.list_scheduler_businesses()`))).rejects.toMatchObject({ cause: { message: expect.stringMatching(/permission denied/) } });
      await tx.execute(sql`reset session authorization`);
    });
  });

  it("flags for the scheduler only a business with a number registration being submitted or in review", async () => {
    await rollbackTest(async (tx) => {
      const business = async (statuses: Array<"submitting" | "in_review" | "approved" | "rejected">) => {
        const businessId = randomUUID();
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Registration listing", timezone: "UTC", businessType: "test" });
        for (const [index, status] of statuses.entries()) await tx.insert(numberRegistrations).values({ businessId, carrier: "twilio", countryCode: ["FR", "DE", "ES"][index]!, numberKind: "local", status });
        return businessId;
      };
      const expected = new Map<string, boolean>([
        [await business([]), false],
        [await business(["submitting"]), true],
        [await business(["in_review", "rejected"]), true],
        [await business(["approved", "rejected"]), false],
      ]);

      await tx.execute(sql`set local session authorization lobbystack_dispatcher`);
      const listed = await listSchedulerBusinesses(tx as unknown as Database);
      expect(new Map(listed.filter((row) => expected.has(row.id)).map((row) => [row.id, row.openRegistration]))).toEqual(expected);
      await tx.execute(sql`reset session authorization`);
      // Only the dispatcher lists them.
      await tx.execute(sql`set local session authorization lobbystack_worker`);
      await expect(withBusinessTransaction(tx as unknown as Database, { actorType: "worker" }, (inner) => inner.execute(sql`select * from app.list_open_number_registration_businesses()`))).rejects.toMatchObject({ cause: { message: expect.stringMatching(/permission denied/) } });
      await tx.execute(sql`reset session authorization`);
    });
  });

  it("lists for the boot backfills only the businesses their jobs would change", async () => {
    await rollbackTest(async (tx) => {
      const embedding = Array.from({ length: 1536 }, () => 0.01);
      // A profile written from the current knowledge has a fingerprint of the profile's format; migration 0220 cleared every older one.
      const business = async (summarySource: "placeholder" | "generated" | "operator", knowledge: { snippet?: boolean; document?: "indexed" | "processing"; chunk?: { embeddingFingerprint: string | null; embeddingStatus: string; embedded: boolean } }, summaryFingerprint: string | null = summarySource === "generated" ? `${PROFILE_FINGERPRINT_PREFIX}written` : null) => {
        const businessId = randomUUID();
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Backfill listing", timezone: "UTC", businessType: "test", summarySource, summaryFingerprint });
        await tx.insert(agents).values({ businessId, isDefault: true, greeting: "Hi", tone: "warm", bookingPolicy: "Confirm first.", transferMode: "never" });
        if (knowledge.snippet) await tx.insert(knowledgeSnippets).values({ businessId, title: "Services", content: "Checkups." });
        if (knowledge.document) {
          const documentId = randomUUID();
          await tx.insert(knowledgeDocuments).values({ id: documentId, businessId, sourceType: "upload", title: "Menu", status: knowledge.document });
          if (knowledge.chunk) await tx.insert(knowledgeChunks).values({ businessId, documentId, sequence: 0, content: "Menu.", contentHash: "a", embeddingFingerprint: knowledge.chunk.embeddingFingerprint, embeddingStatus: knowledge.chunk.embeddingStatus, ...(knowledge.chunk.embedded ? { embedding } : {}) });
        }
        return businessId;
      };
      const current = { embeddingFingerprint: "current", embeddingStatus: "completed", embedded: true };
      const empty = await business("placeholder", {});
      const withSnippet = await business("placeholder", { snippet: true });
      const withDocument = await business("placeholder", { document: "indexed", chunk: current });
      const unindexed = await business("placeholder", { document: "processing" });
      const generated = await business("generated", { snippet: true });
      const written = await business("operator", { document: "indexed", chunk: current });
      const otherModel = await business("generated", { document: "indexed", chunk: { ...current, embeddingFingerprint: "previous" } });
      const neverEmbedded = await business("generated", { document: "indexed", chunk: { embeddingFingerprint: null, embeddingStatus: "pending", embedded: false } });
      const failed = await business("generated", { document: "indexed", chunk: { ...current, embeddingStatus: "failed" } });
      const summaryOnly = await business("generated", { snippet: true }, null);
      // The previous release's worker saved a summary after the migration ran, with its own fingerprint.
      const previousFormat = await business("generated", { snippet: true }, "f".repeat(64));
      const all = new Set<string>([empty, withSnippet, withDocument, unindexed, generated, written, otherModel, neverEmbedded, failed, summaryOnly, previousFormat]);

      await tx.execute(sql`set local session authorization lobbystack_dispatcher`);
      const db = tx as unknown as Database;
      expect((await listSummaryBackfillBusinesses(db)).filter((id) => all.has(id)).sort()).toEqual([withSnippet, withDocument, written, summaryOnly, previousFormat].sort());
      // An entry not embedded yet needs the job too (migration 0244).
      expect((await listReembedBusinesses(db, "current")).filter((id) => all.has(id)).sort()).toEqual([withSnippet, generated, summaryOnly, previousFormat, otherModel, neverEmbedded, failed].sort());
      await tx.execute(sql`reset session authorization`);
    });
  });

  it("runs payout generation with the worker role and worker RLS actor", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const userId = randomUUID();
      const email = `${userId}@example.invalid`;
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Payout test", timezone: "UTC", businessType: "test" });
      await tx.insert(users).values({ id: userId, email, normalizedEmail: email });
      const [profile] = await tx.insert(affiliateProfiles).values({ userId, referralCode: randomUUID(), payoutEmail: email }).returning();
      const [payment] = await tx.insert(billingTransactions).values({ businessId, kind: "order", sourceId: randomUUID(), status: "paid", amountCents: 100_000, currency: "usd", occurredAt: new Date("1999-01-01") }).returning();
      const [commission] = await tx.insert(affiliateCommissions).values({ affiliateProfileId: profile!.id, referredBusinessId: businessId, sourceKey: randomUUID(), billingTransactionId: payment!.id, amountCents: 100_000, commissionCents: 20_000, currency: "usd", occurredAt: new Date("1999-01-01"), clearsAt: new Date("1999-02-01") }).returning();
      await tx.execute(sql`set local role lobbystack_worker`);
      const context = { db: tx as unknown as Database };
      const input = { periodKey: `test-${randomUUID().slice(0, 8)}`, createdAt: "2000-01-01T00:00:00Z" };
      const first = await generateAffiliatePayoutRun(context, input);
      const second = await generateAffiliatePayoutRun(context, input);
      expect(first.assignedCommissions).toBeGreaterThanOrEqual(1);
      expect(second.payoutRunId).toBe(first.payoutRunId);
      expect(second.assignedCommissions).toBe(0);
      expect(second.totalCents).toBe(first.totalCents);
      await withBusinessTransaction(context.db, { actorType: "worker" }, async (workerTx) => {
        const items = await workerTx.select().from(affiliatePayoutItems).where(eq(affiliatePayoutItems.affiliateProfileId, profile!.id));
        expect(items).toHaveLength(1);
        expect(items[0]!.amountCents).toBe(20_000);
        expect(items[0]!.affiliateEmail).toBe(email);
        const [assigned] = await workerTx.select().from(affiliateCommissions).where(eq(affiliateCommissions.id, commission!.id));
        expect(assigned!.payoutItemId).toBe(items[0]!.id);
      });
    });
  });

  it("serializes concurrent payout generation across periods", async () => {
    await rollbackTest(async (tx) => {
      await tx.execute(sql`set local role lobbystack_worker`);
      await generateAffiliatePayoutRun({ db: tx as unknown as Database }, { periodKey: `test-${randomUUID().slice(0, 8)}`, createdAt: "2000-01-01T00:00:00Z" });
      let failure: unknown;
      try {
        await rollbackTest(async (otherTx) => {
          await otherTx.execute(sql`set local role lobbystack_worker`);
          await otherTx.execute(sql`set local lock_timeout = '100ms'`);
          await generateAffiliatePayoutRun({ db: otherTx as unknown as Database }, { periodKey: `test-${randomUUID().slice(0, 8)}`, createdAt: "2000-01-01T00:00:00Z" });
        });
      } catch (error) {
        failure = error;
      }
      const error = failure as { code?: string; cause?: { code?: string } } | undefined;
      // 55P03 is lock_not_available, rather than a grant or constraint failure.
      expect(error?.cause?.code ?? error?.code).toBe("55P03");
    });
  });

  it("reports one subscription start when two live events race for the same checkout", async () => {
    // Polar delivers subscription.active beside order.paid, and the worker queue
    // can run both at once. Without serialization both read the free account
    // before either upsert commits, and the funnel counts webhooks not customers.
    const businessId = randomUUID();
    const payload = { billingKey: `business:${businessId}`, plan: "starter", status: "active", billingInterval: "monthly" };
    await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Billing race test", timezone: "UTC", businessType: "test" });
    const events = await client!.db.insert(providerEvents).values([
      { provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "subscription.active", businessId, payload },
      { provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "order.paid", businessId, payload },
    ]).returning({ id: providerEvents.id });
    try {
      const context = { db: client!.db as unknown as Database };

      // While one reconciliation is open, a second worker cannot reach the
      // account at all: the business-scoped advisory lock is held for the whole
      // transaction, so it cannot read the still-free account and report a
      // second start. Without that lock this acquisition succeeds immediately.
      let blocked: unknown;
      await rollbackTest(async (tx) => {
        await tx.execute(sql`set local role lobbystack_worker`);
        await reconcileBillingProviderEvent({ db: tx as unknown as Database }, { businessId, providerEventId: events[0]!.id });
        try {
          await client!.db.transaction(async (other) => {
            await other.execute(sql`set local lock_timeout = '250ms'`);
            await other.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`billing-reconcile:${businessId}`}, 0))`);
          });
        } catch (error) {
          blocked = error;
        }
      });
      const lockError = blocked as { code?: string; cause?: { code?: string } } | undefined;
      // 55P03 is lock_not_available.
      expect(lockError?.cause?.code ?? lockError?.code).toBe("55P03");

      // Once the first event has committed, the follow-up event for the same
      // checkout reconciles without reporting a second start.
      for (const event of events) await reconcileBillingProviderEvent(context, { businessId, providerEventId: event.id });
      const starts = await client!.db.select({ id: productEvents.id }).from(productEvents)
        .where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "billing.subscription_started")));
      expect(starts).toHaveLength(1);

      const [account] = await client!.db.select({ plan: billingAccounts.plan, state: billingAccounts.subscriptionState }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId));
      expect(account).toMatchObject({ plan: "starter", state: "active" });
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("keeps a canceled subscription canceled when an older Polar event arrives late", async () => {
    // Polar retries a delivery that failed before the revoke with its original, older snapshot.
    const businessId = randomUUID();
    const subscription = { billingKey: `business:${businessId}`, plan: "pro", billingInterval: "monthly", subscriptionId: "sub_1" };
    await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Billing order test", timezone: "UTC", businessType: "test" });
    const events = await client!.db.insert(providerEvents).values([
      { provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "subscription.revoked", businessId, payload: { ...subscription, subscriptionState: "canceled", subscriptionModifiedAt: "2026-09-02T00:00:00.000Z" } },
      { provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "subscription.updated", businessId, payload: { ...subscription, subscriptionState: "active", subscriptionModifiedAt: "2026-09-01T00:00:00.000Z" } },
    ]).returning({ id: providerEvents.id });
    try {
      for (const event of events) await reconcileBillingProviderEvent({ db: client!.db as unknown as Database }, { businessId, providerEventId: event.id });
      const [account] = await client!.db.select({ plan: billingAccounts.plan, state: billingAccounts.subscriptionState }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId));
      expect(account).toMatchObject({ plan: "pro", state: "canceled" });
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("keeps the stored plan when a Polar event names a product no plan maps to", async () => {
    const businessId = randomUUID();
    await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Billing product test", timezone: "UTC", businessType: "test" });
    await client!.db.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: "pro", subscriptionState: "active" });
    const [event] = await client!.db.insert(providerEvents).values({ provider: "polar", providerEventId: `evt-${randomUUID()}`, eventType: "subscription.updated", businessId, payload: { billingKey: `business:${businessId}`, subscriptionState: "active", product: { name: "Pro Monthly + AI SMS" } } }).returning({ id: providerEvents.id });
    try {
      await reconcileBillingProviderEvent({ db: client!.db as unknown as Database }, { businessId, providerEventId: event!.id });
      const [account] = await client!.db.select({ plan: billingAccounts.plan }).from(billingAccounts).where(eq(billingAccounts.businessId, businessId));
      expect(account?.plan).toBe("pro");
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("takes the usage lock before a status read writes the month row", async () => {
    // Browser calls read the usage status and then reserve; phone calls take
    // the usage lock first and write the month row last. A status read that
    // wrote the row before taking the lock deadlocked against a phone call.
    const businessId = randomUUID();
    let blocked: unknown;
    await rollbackTest(async (tx) => {
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Usage lock test", timezone: "UTC", businessType: "test" });
      await tx.execute(sql`set local role lobbystack_worker`);
      const status = await getBillingUsageStatus({ db: tx as unknown as Database }, { businessId });
      try {
        await client!.db.transaction(async (other) => {
          await other.execute(sql`set local lock_timeout = '250ms'`);
          await other.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`billing-usage:${businessId}:${status.periodKey}`}, 0))`);
        });
      } catch (error) {
        blocked = error;
      }
    });
    const lockError = blocked as { code?: string; cause?: { code?: string } } | undefined;
    // 55P03 is lock_not_available.
    expect(lockError?.cause?.code ?? lockError?.code).toBe("55P03");
  });

  it("checks the website chat and call allowances without writing the month's usage", async () => {
    // The widget asks on every open whether to offer the chat and a call. Each
    // chat and call still reserves under the usage lock before it starts.
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const periodKey = periodKeyFor();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Allowance read test", timezone: "UTC", businessType: "test" });
      // The free plan's 30 minutes and 50 website chats are used up.
      await tx.insert(billingUsageEvents).values([
        { businessId, periodKey, sourceKey: `voice:${randomUUID()}`, usageKind: "voice_seconds", quantity: 1_800, planAtRecordTime: "free_cloud", syncStatus: "skipped" },
        ...Array.from({ length: 50 }, () => ({ businessId, periodKey, sourceKey: `chat:${randomUUID()}`, usageKind: "chat_ai_tokens", quantity: 1, planAtRecordTime: "free_cloud", syncStatus: "skipped" })),
      ]);
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      expect(await getWidgetChatAllowance({ db }, { businessId })).toEqual({ allowed: false, errorCode: "chat_ai_limit_reached", plan: "free_cloud" });
      expect(await getWebVoiceBillingAllowance({ db }, { businessId })).toEqual({ allowed: false, errorCode: "voice_limit_reached", maxDurationMs: 0, plan: "free_cloud" });
      await tx.execute(sql`reset role`);
      expect(await tx.select({ periodKey: billingUsageMonths.periodKey }).from(billingUsageMonths).where(eq(billingUsageMonths.businessId, businessId))).toEqual([]);
    });
  });

  it("checks the website chat and call allowances while a call holds the usage lock", async () => {
    // Opening the chat doesn't wait for a call that is reserving its minutes.
    const businessId = randomUUID();
    const call = await client!.pool.connect();
    try {
      await call.query("begin");
      await call.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`billing-usage:${businessId}:${periodKeyFor()}`]);
      await rollbackTest(async (tx) => {
        await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Allowance lock test", timezone: "UTC", businessType: "test" });
        await tx.execute(sql`set local role lobbystack_worker`);
        // Waiting for the lock fails with lock_not_available instead of hanging the test.
        await tx.execute(sql`set local lock_timeout = '250ms'`);
        const db = tx as unknown as Database;
        expect(await getWidgetChatAllowance({ db }, { businessId })).toEqual({ allowed: true, errorCode: null, plan: "free_cloud" });
        expect(await getWebVoiceBillingAllowance({ db }, { businessId })).toMatchObject({ allowed: true, errorCode: null, plan: "free_cloud" });
      });
    } finally {
      await call.query("rollback");
      call.release();
    }
  });

  it("counts only the operator's own test call, not a customer reaching the website widget", async () => {
    // A visitor calling the business through the embedded widget is web_voice
    // with media and an end, exactly like the operator's test call. Counting it
    // tells someone they have heard their agent when they have not, and fires
    // the activation event the moment they open the dashboard.
    const businessId = randomUUID();
    await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Widget call test", timezone: "UTC", businessType: "test" });
    try {
      const mediaStartedAt = new Date(Date.now() - 120_000);
      const endedAt = new Date(Date.now() - 60_000);
      await client!.db.insert(calls).values([
        { businessId, provider: "openai", providerCallId: randomUUID(), transport: "web_voice", status: "completed", widgetId: "widget_public_site", startedAt: mediaStartedAt, mediaStartedAt, endedAt },
        { businessId, provider: "openai", providerCallId: randomUUID(), transport: "web_voice", status: "completed", widgetId: DASHBOARD_TEST_CALL_WIDGET_ID, startedAt: mediaStartedAt, mediaStartedAt, endedAt },
      ]);

      const heard = await client!.db.select({ count: sql<number>`count(*)::int` }).from(calls).where(and(
        eq(calls.businessId, businessId),
        eq(calls.transport, "web_voice"),
        eq(calls.widgetId, DASHBOARD_TEST_CALL_WIDGET_ID),
        isNull(calls.prospectDemoId),
        isNotNull(calls.mediaStartedAt),
        isNotNull(calls.endedAt),
      ));
      expect(heard[0]?.count).toBe(1);

      // Without the widget filter both rows qualify, which is the bug.
      const unfiltered = await client!.db.select({ count: sql<number>`count(*)::int` }).from(calls).where(and(
        eq(calls.businessId, businessId),
        eq(calls.transport, "web_voice"),
        isNull(calls.prospectDemoId),
        isNotNull(calls.mediaStartedAt),
        isNotNull(calls.endedAt),
      ));
      expect(unfiltered[0]?.count).toBe(2);
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("reads the crawl for the business's own site, even when another crawl is newer", async () => {
    // Submit A, then B, then A again: A reuses its first import, so B stays the
    // newest row. Reading by creation time alone reports the wrong site.
    const businessId = randomUUID();
    await client!.db.insert(businesses).values({ id: businessId, slug: businessId, name: "Resubmitted website", timezone: "UTC", businessType: "test", websiteUrl: "https://a.example" });
    try {
      const older = new Date(Date.now() - 60_000);
      await client!.db.insert(websiteIngestionJobs).values([
        { businessId, websiteUrl: "https://a.example", provider: "firecrawl", status: "completed", importedCount: 10, pageLimit: 10, createdAt: older },
        { businessId, websiteUrl: "https://b.example", provider: "firecrawl", status: "failed", importedCount: 0, pageLimit: 10 },
      ]);
      const current = await client!.db.transaction(async (tx) => await currentWebsiteIngestion(tx, businessId));
      expect(current?.websiteUrl).toBe("https://a.example");

      // A business that names no site falls back to the newest crawl.
      await client!.db.update(businesses).set({ websiteUrl: null }).where(eq(businesses.id, businessId));
      const fallback = await client!.db.transaction(async (tx) => await currentWebsiteIngestion(tx, businessId));
      expect(fallback?.websiteUrl).toBe("https://b.example");
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("keeps a failed expired-upload deletion claimed and retryable without resurrection", async () => {
    const businessId = randomUUID();
    const objectId = randomUUID();
    const objectKey = `${businessId}/expired-upload`;
    await client!.db.transaction(async (tx) => {
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Storage sweep test", timezone: "UTC", businessType: "test" });
      await tx.insert(storageObjects).values({ id: objectId, businessId, objectKey, purpose: "attachment", fileName: "expired.txt", contentType: "text/plain", contentLength: 3, status: "pending", expiresAt: new Date(Date.now() - 60_000) });
    });
    const present = new Set([objectKey]);
    const deleted: string[] = [];
    const provider = {
      createUpload: async () => ({ url: "https://example.invalid" }),
      headObject: async ({ key }: { key: string }) => (present.has(key) ? { length: 3, contentType: "text/plain" } : null),
      deleteObject: async ({ key }: { key: string }) => { deleted.push(key); },
      createDownloadUrl: async () => "https://example.invalid",
    };
    try {
      await expect(deleteExpiredObjectsForBusiness({ db: client!.db }, { businessId }, provider)).rejects.toThrow("still present after deletion");
      const [claimed] = await client!.db.select({ status: storageObjects.status }).from(storageObjects).where(eq(storageObjects.id, objectId));
      expect(claimed!.status).toBe(EXPIRED_UPLOAD_STATUS);
      // finalizeUpload promotes only `pending`, so nothing can resurrect the claim.
      const promoted = await client!.db.update(storageObjects).set({ status: "ready" }).where(and(eq(storageObjects.id, objectId), eq(storageObjects.status, "pending"))).returning({ id: storageObjects.id });
      expect(promoted).toHaveLength(0);

      present.delete(objectKey);
      await expect(deleteExpiredObjectsForBusiness({ db: client!.db }, { businessId }, provider)).resolves.toBe(1);
      expect(await client!.db.select({ id: storageObjects.id }).from(storageObjects).where(eq(storageObjects.id, objectId))).toHaveLength(0);
      expect(deleted).toEqual([objectKey, objectKey]);
    } finally {
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("hands recording copies no call points at to the expired-upload sweep (0088)", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const callId = randomUUID();
      const createdAt = new Date(Date.now() - 3 * 24 * 60 * 60_000);
      const [linked, replaced, abandoned] = [randomUUID(), randomUUID(), randomUUID()];
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Orphaned recording test", timezone: "UTC", businessType: "test" });
      await tx.insert(storageObjects).values([linked, replaced, abandoned].map((id) => ({ id, businessId, objectKey: `${businessId}/recording/${callId}/${id}.wav`, purpose: "recording", fileName: `${callId}.wav`, contentType: "audio/wav", contentLength: 1, status: id === abandoned ? "pending" : "ready", createdAt })));
      await tx.insert(calls).values({ id: callId, businessId, providerCallId: `rtc_${callId}`, transport: "phone", status: "completed", startedAt: createdAt, recordingObjectId: linked });

      await tx.execute(sql.raw(readFileSync(new URL("../../../db/migrations/0088_orphaned_recording_expiry.sql", import.meta.url), "utf8")));

      const rows = await tx.select({ id: storageObjects.id, status: storageObjects.status, expiresAt: storageObjects.expiresAt }).from(storageObjects).where(eq(storageObjects.businessId, businessId));
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(linked)).toMatchObject({ status: "ready", expiresAt: null });
      for (const orphan of [replaced, abandoned]) {
        expect(byId.get(orphan)).toMatchObject({ status: "pending", expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60_000) });
      }
    });
  });

  it("hands a partner host's upload relay a pending upload only under the access creating it took", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const [owner, viewer, outsider] = [randomUUID(), randomUUID(), randomUUID()];
      const [knowledge, attachment, expired, ready] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await tx.insert(users).values([owner, viewer, outsider].map((id) => ({ id, email: `${id}@example.invalid`, normalizedEmail: `${id}@example.invalid` })));
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Upload relay test", timezone: "UTC", businessType: "test" });
      await tx.insert(businessMemberships).values([{ businessId, userId: owner, role: "business_owner" }, { businessId, userId: viewer, role: "viewer" }]);
      const later = new Date(Date.now() + 60 * 60_000);
      await tx.insert(storageObjects).values([
        { id: knowledge, businessId, objectKey: `${businessId}/knowledge/${knowledge}/doc.pdf`, purpose: "knowledge", fileName: "doc.pdf", contentType: "application/pdf", contentLength: 4, checksum: "c3VtCg==", status: "pending", expiresAt: later },
        { id: attachment, businessId, objectKey: `${businessId}/attachment/${attachment}/note.txt`, purpose: "attachment", fileName: "note.txt", contentType: "text/plain", contentLength: 3, status: "pending", expiresAt: later },
        { id: expired, businessId, objectKey: `${businessId}/knowledge/${expired}/old.pdf`, purpose: "knowledge", fileName: "old.pdf", contentType: "application/pdf", contentLength: 4, checksum: "c3VtCg==", status: "pending", expiresAt: new Date(Date.now() - 60_000) },
        { id: ready, businessId, objectKey: `${businessId}/knowledge/${ready}/done.pdf`, purpose: "knowledge", fileName: "done.pdf", contentType: "application/pdf", contentLength: 4, checksum: "c3VtCg==", status: "ready" },
      ]);
      await tx.execute(sql`set local role lobbystack_app`);
      const context = { db: tx as unknown as Database };

      expect(await pendingUploadTarget(context, { userId: owner, businessId, objectId: knowledge })).toEqual({ key: `${businessId}/knowledge/${knowledge}/doc.pdf`, contentType: "application/pdf", length: 4, checksum: "c3VtCg==" });
      // A knowledge document needs an admin, as creating it did; other uploads any member.
      await expect(pendingUploadTarget(context, { userId: viewer, businessId, objectId: knowledge })).rejects.toThrow();
      expect(await pendingUploadTarget(context, { userId: viewer, businessId, objectId: attachment })).toEqual({ key: `${businessId}/attachment/${attachment}/note.txt`, contentType: "text/plain", length: 3 });
      await expect(pendingUploadTarget(context, { userId: outsider, businessId, objectId: attachment })).rejects.toThrow();
      // An expired or finished upload takes no more bytes.
      expect(await pendingUploadTarget(context, { userId: owner, businessId, objectId: expired })).toBeNull();
      expect(await pendingUploadTarget(context, { userId: owner, businessId, objectId: ready })).toBeNull();
    });
  });

  it("skips expired rows another sweep already locked", async () => {
    const businessId = randomUUID();
    const keys = [`${businessId}/expired-a`, `${businessId}/expired-b`];
    await client!.db.transaction(async (tx) => {
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Storage lock test", timezone: "UTC", businessType: "test" });
      await tx.insert(storageObjects).values(keys.map((objectKey, index) => ({ id: randomUUID(), businessId, objectKey, purpose: "attachment", fileName: `expired-${index}.txt`, contentType: "text/plain", contentLength: 1, status: "pending", expiresAt: new Date(Date.now() - 60_000) })));
    });
    const blocker = await client!.pool.connect();
    const deleted: string[] = [];
    const provider = {
      createUpload: async () => ({ url: "https://example.invalid" }),
      headObject: async () => null,
      deleteObject: async ({ key }: { key: string }) => { deleted.push(key); },
      createDownloadUrl: async () => "https://example.invalid",
    };
    try {
      await blocker.query("begin");
      await blocker.query("select id from storage_objects where business_id = $1 for update", [businessId]);
      // A concurrent sweep must skip the locked rows rather than block on them.
      const sweep = deleteExpiredObjectsForBusiness({ db: client!.db }, { businessId }, provider);
      sweep.catch(() => undefined);
      const result = await Promise.race([
        sweep,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("sweep blocked instead of skipping locked rows")), 3_000)),
      ]);
      expect(result).toBe(0);
      expect(deleted).toHaveLength(0);

      await blocker.query("rollback");
      await expect(deleteExpiredObjectsForBusiness({ db: client!.db }, { businessId }, provider)).resolves.toBe(2);
      expect(deleted.sort()).toEqual([...keys].sort());
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
      await client!.db.delete(businesses).where(eq(businesses.id, businessId));
    }
  });

  it("retains a reconciled reservation when the provider binding changed after validation", async () => {
    await rollbackTest(async (tx) => {
      const businessId = randomUUID();
      const conversationId = randomUUID();
      const callId = randomUUID();
      await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Voice bind fence test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
      await tx.insert(conversations).values({ id: conversationId, businessId, channel: "web_voice" });
      await tx.insert(calls).values({ id: callId, businessId, conversationId, providerCallId: `webcall_${callId}`, transport: "web_voice", provider: "openai_realtime", status: "started", startedAt: new Date(Date.now() - 60 * 60_000), webCallMaxDurationMs: 300_000 });
      await tx.execute(sql`set local role lobbystack_worker`);
      const db = tx as unknown as Database;
      // A late bind replaces the placeholder with the real provider call ID. It must run
      // under the worker RLS context, otherwise FORCE RLS filters the write to zero rows.
      await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (workerTx) => {
        await workerTx.update(calls).set({ providerCallId: "rtc_late_bind" }).where(eq(calls.id, callId));
      });
      // Validated against the placeholder, completion must not release the reservation.
      expect(await completeCall({ db }, { businessId, callId, status: "failed", endedAt: new Date().toISOString(), disposition: "reconciled_unconsumed_attested", providerDurationSeconds: 0, mediaDurationSeconds: 0, expectedProviderCallId: `webcall_${callId}` })).toBe(false);
      const [stillOpen] = await tx.select({ endedAt: calls.endedAt }).from(calls).where(eq(calls.id, callId));
      expect(stillOpen!.endedAt).toBeNull();
      // The current binding finalizes.
      expect(await completeCall({ db }, { businessId, callId, status: "failed", endedAt: new Date().toISOString(), disposition: "reconciled_unconsumed_attested", providerDurationSeconds: 0, mediaDurationSeconds: 0, expectedProviderCallId: "rtc_late_bind" })).toBe(true);
    });
  });
});
