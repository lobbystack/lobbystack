import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agents, apiKeys, auditLogs, businesses, calls, createDatabaseClient, inboxItems, knowledgeChunks, knowledgeDocuments, knowledgeSnippets, storageObjects, unansweredQuestions, websiteIngestionJobs } from "@lobbystack/db";
import { apiCallRecordingSchema, apiKnowledgeEntrySchema, apiKnowledgeSourceDetailSchema } from "@lobbystack/shared";

import { PublicApiError } from "./errors";
import { generateApiKey } from "./apiKeys";
import { answerKnowledgeQuestionForApi, completeMessageForApi, dismissKnowledgeQuestionForApi, getCallRecordingForApi, getKnowledgeSourceForApi, listKnowledgeQuestionsForApi, listKnowledgeSourcesForApi, searchKnowledgeForApi, type ApiKeyCaller } from "./operations";

// Knowledge search, unanswered questions, messages and recording links through
// the v1 operations, as the lobbystack_worker role the admin serves /api/v1
// with, so RLS keeps each key inside its business.

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Knowledge API integration tests require a dedicated local test database.");
  }
}

function roleUrl(role: string): string {
  const url = new URL(testUrl!);
  url.searchParams.set("options", `-c role=${role}`);
  return url.toString();
}

const admin = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
const worker = testUrl ? createDatabaseClient("lobbystack_worker", { DATABASE_URL: roleUrl("lobbystack_worker") }) : undefined;

type Fixture = { businessId: string; caller: ApiKeyCaller };
let a: Fixture;
let b: Fixture;

async function createFixture(label: string): Promise<Fixture> {
  const businessId = randomUUID();
  await admin!.db.insert(businesses).values({ id: businessId, slug: `knowledge-api-${label}-${businessId}`, name: `Knowledge API ${label}`, timezone: "UTC", businessType: "test" });
  await admin!.db.insert(agents).values({ businessId, isDefault: true, greeting: "Hi", tone: "warm", bookingPolicy: "Book", transferMode: "never" });
  const generated = generateApiKey();
  const [key] = await admin!.db.insert(apiKeys).values({ businessId, name: label, prefix: generated.prefix, keyHash: generated.keyHash, scopes: ["knowledge:read", "knowledge:write", "messages:write", "calls:read"] }).returning({ id: apiKeys.id });
  return { businessId, caller: { businessId, apiKeyId: key!.id } };
}

async function page(businessId: string, input: { url: string; text: string; websiteDocumentId?: string | null }) {
  const [document] = await admin!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title: new URL(input.url).pathname, sourceUrl: input.url, status: "indexed", websiteDocumentId: input.websiteDocumentId ?? null }).returning({ id: knowledgeDocuments.id });
  await admin!.db.insert(knowledgeChunks).values({ businessId, documentId: document!.id, sequence: 0, content: input.text, contentHash: randomUUID() });
  return document!.id;
}

async function expectApiError(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.then(() => null, (value: unknown) => value);
  expect(error).toBeInstanceOf(PublicApiError);
  expect(error).toMatchObject({ status, code });
}

describe.skipIf(!testUrl)("knowledge, messages and recordings in the v1 API", () => {
  beforeAll(async () => {
    a = await createFixture("a");
    b = await createFixture("b");
  });
  afterAll(async () => {
    if (a && b) await admin!.db.delete(businesses).where(inArray(businesses.id, [a.businessId, b.businessId]));
    await Promise.all([admin?.pool.end(), worker?.pool.end()]);
  });

  it("searches a business's knowledge as the agent does, and only that business's", async () => {
    const context = { db: worker!.db };
    const pricing = await page(a.businessId, { url: "https://harbor.example/pricing", text: "Starter costs $49 a month and Pro costs $149 a month." });
    await page(b.businessId, { url: "https://other.example/pricing", text: "Starter costs $9 a month at the other business." });
    const passages = await searchKnowledgeForApi(context, a.caller, { query: "How much does Starter cost a month?" });
    expect(passages[0]).toEqual({ kind: "document", source_id: pricing, title: "/pricing", url: "https://harbor.example/pricing", content: expect.stringContaining("$49") });
    expect(passages.map((passage) => passage.url)).not.toContain("https://other.example/pricing");
    // A text entry or FAQ that matches comes after the passages, as the agent's own lookup returns it.
    const [entry] = await admin!.db.insert(knowledgeSnippets).values({ businessId: a.businessId, title: "Starter discount", content: "Starter is 20% off for the first three months for nonprofits.", priority: 5 }).returning({ id: knowledgeSnippets.id });
    await admin!.db.insert(knowledgeSnippets).values({ businessId: b.businessId, title: "Starter discount", content: "The other business's Starter discount.", priority: 5 });
    const withEntry = await searchKnowledgeForApi(context, a.caller, { query: "Is there a Starter discount?" });
    expect(withEntry.filter((match) => match.kind === "entry")).toEqual([{ kind: "entry", source_id: entry!.id, title: "Starter discount", url: null, content: "Starter is 20% off for the first three months for nonprofits." }]);
    await expectApiError(searchKnowledgeForApi(context, a.caller, { query: "Starter", agent_id: randomUUID() }), 404, "not_found");
  });

  it("returns a source's text and its website, and lists a website's pages", async () => {
    const context = { db: worker!.db };
    const [root] = await admin!.db.insert(knowledgeDocuments).values({ businessId: a.businessId, sourceType: "website", title: "Harbor", sourceUrl: "https://harbor.example/", status: "indexed" }).returning({ id: knowledgeDocuments.id });
    await admin!.db.insert(websiteIngestionJobs).values({ businessId: a.businessId, rootDocumentId: root!.id, websiteUrl: "https://harbor.example/", provider: "firecrawl", status: "completed", pageLimit: 64 });
    const about = await page(a.businessId, { url: "https://harbor.example/about", text: "We opened in 1998.", websiteDocumentId: root!.id });
    const source = await getKnowledgeSourceForApi(context, a.caller, about);
    expect(apiKnowledgeSourceDetailSchema.parse(source)).toMatchObject({ type: "page", parent_id: root!.id, content: "We opened in 1998.", content_truncated: false });
    expect((await listKnowledgeSourcesForApi(context, a.caller, { parentId: root!.id })).data.map((row) => row.id)).toEqual([about]);
    await expectApiError(getKnowledgeSourceForApi(context, b.caller, about), 404, "not_found");
  });

  it("lists, answers and dismisses unanswered questions, inside the key's business", async () => {
    const context = { db: worker!.db };
    const question = async (businessId: string, text: string, timesAsked = 1) => (await admin!.db.insert(unansweredQuestions).values({ businessId, question: text, normalizedQuestion: text.toLowerCase(), lastChannel: "voice", timesAsked }).returning({ id: unansweredQuestions.id }))[0]!.id;
    const parking = await question(a.businessId, "Do you have parking?", 3);
    const dogs = await question(a.businessId, "Can I bring my dog?");
    const elsewhere = await question(b.businessId, "Are you open Sundays?");

    const listed = await listKnowledgeQuestionsForApi(context, a.caller);
    expect(listed.data.map((row) => row.id)).toEqual([parking, dogs]);
    expect(listed).toMatchObject({ has_more: false, data: [{ question: "Do you have parking?", times_asked: 3, last_channel: "voice" }, {}] });

    const faq = apiKnowledgeEntrySchema.parse(await answerKnowledgeQuestionForApi(context, a.caller, parking, { answer: "Yes, behind the building." }));
    expect(faq).toMatchObject({ type: "faq", title: "Do you have parking?", content: "Yes, behind the building.", agent_id: null });
    const [snippet] = await admin!.db.select({ businessId: knowledgeSnippets.businessId }).from(knowledgeSnippets).where(eq(knowledgeSnippets.id, faq.id));
    expect(snippet?.businessId).toBe(a.businessId);
    await expectApiError(answerKnowledgeQuestionForApi(context, a.caller, parking, { answer: "Again." }), 409, "conflict");

    await dismissKnowledgeQuestionForApi(context, a.caller, dogs);
    const rows = await admin!.db.select({ id: unansweredQuestions.id, status: unansweredQuestions.status }).from(unansweredQuestions).where(inArray(unansweredQuestions.id, [parking, dogs, elsewhere]));
    expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({ [parking]: "answered", [dogs]: "dismissed", [elsewhere]: "open" });
    expect((await listKnowledgeQuestionsForApi(context, a.caller)).data).toEqual([]);

    await expectApiError(dismissKnowledgeQuestionForApi(context, a.caller, elsewhere), 404, "not_found");
    await expectApiError(answerKnowledgeQuestionForApi(context, a.caller, elsewhere, { answer: "Yes." }), 404, "not_found");
    const audited = await admin!.db.select({ eventType: auditLogs.eventType }).from(auditLogs).where(eq(auditLogs.businessId, a.businessId));
    expect(audited.map((row) => row.eventType)).toEqual(expect.arrayContaining(["api.knowledge_question.answered", "api.knowledge_question.dismissed"]));
  });

  it("marks a message done once, and never another business's", async () => {
    const context = { db: worker!.db };
    const message = async (businessId: string) => (await admin!.db.insert(inboxItems).values({ businessId, kind: "voice_message", title: "Callback", body: "Please call back.", status: "open" }).returning({ id: inboxItems.id }))[0]!.id;
    const mine = await message(a.businessId);
    const theirs = await message(b.businessId);
    expect(await completeMessageForApi(context, a.caller, mine)).toMatchObject({ id: mine, status: "done" });
    expect(await completeMessageForApi(context, a.caller, mine)).toMatchObject({ id: mine, status: "done" });
    await expectApiError(completeMessageForApi(context, a.caller, theirs), 404, "not_found");
    const [row] = await admin!.db.select({ status: inboxItems.status }).from(inboxItems).where(eq(inboxItems.id, theirs));
    expect(row?.status).toBe("open");
  });

  it("links to a call's recording for a few minutes, and answers 404 without one", async () => {
    const context = { db: worker!.db };
    const signed: Array<{ key: string; expiresInSeconds: number }> = [];
    const storage = { createDownloadUrl: async (input: { key: string; expiresInSeconds: number }) => { signed.push(input); return `https://storage.example/${input.key}?signature=abc`; } };
    const call = async (businessId: string, recordingObjectId: string | null) => (await admin!.db.insert(calls).values({ businessId, provider: "twilio", providerCallId: `CA${randomUUID()}`, transport: "twilio", status: "completed", startedAt: new Date(), recordingObjectId }).returning({ id: calls.id }))[0]!.id;
    const objectKey = `${a.businessId}/recording/${randomUUID()}/call.mp3`;
    const [object] = await admin!.db.insert(storageObjects).values({ businessId: a.businessId, objectKey, purpose: "recording", fileName: "call.mp3", contentType: "audio/mpeg", contentLength: 2048, status: "ready" }).returning({ id: storageObjects.id });
    const recorded = await call(a.businessId, object!.id);
    const silent = await call(a.businessId, null);
    const theirs = await call(b.businessId, null);

    const link = apiCallRecordingSchema.parse(await getCallRecordingForApi(context, a.caller, recorded, storage));
    expect(link).toMatchObject({ url: `https://storage.example/${objectKey}?signature=abc`, content_type: "audio/mpeg", file_name: "call.mp3", size_bytes: 2048 });
    expect(signed).toEqual([{ key: objectKey, expiresInSeconds: 300 }]);
    expect(new Date(link.expires_at).getTime() - Date.now()).toBeLessThanOrEqual(300_000);

    await expectApiError(getCallRecordingForApi(context, a.caller, silent, storage), 404, "not_found");
    await expectApiError(getCallRecordingForApi(context, a.caller, theirs, storage), 404, "not_found");
    await admin!.db.update(storageObjects).set({ retentionUntil: new Date(Date.now() - 1_000) }).where(eq(storageObjects.id, object!.id));
    await expectApiError(getCallRecordingForApi(context, a.caller, recorded, storage), 404, "not_found");
    expect(signed).toHaveLength(1);
  });
});
