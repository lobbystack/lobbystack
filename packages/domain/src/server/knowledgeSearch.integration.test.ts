import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, createDatabaseClient, knowledgeChunks, knowledgeDocuments, productEvents, withBusinessTransaction } from "@lobbystack/db";

import { knowledgeQueryTerms } from "../knowledgeRanking";
import { indexDocumentText, keywordSearchStatement, searchKnowledgeEvidence, semanticSearchStatement } from "./knowledge";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Knowledge search integration tests require a dedicated local test database.");
  }
}
const migrator = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
// Searches run as the worker role under RLS, as on a call. The test connects as a superuser, which may act as it.
const worker = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
worker?.pool.on("connect", (client) => { void client.query("set session authorization lobbystack_worker"); });

const createdBusinesses: string[] = [];
afterAll(async () => {
  if (createdBusinesses.length) await migrator!.db.delete(businesses).where(inArray(businesses.id, createdBusinesses));
  await Promise.all([migrator?.pool.end(), worker?.pool.end()]);
});

async function createBusiness(): Promise<string> {
  const id = randomUUID();
  await migrator!.db.insert(businesses).values({ id, slug: id, name: "Search test", timezone: "UTC", businessType: "test", telemetryEnabled: false });
  createdBusinesses.push(id);
  return id;
}

const DIMENSIONS = 1536;
/** A unit vector along one axis, so each fixture is nearest to exactly one query. */
function axis(index: number): number[] {
  return Array.from({ length: DIMENSIONS }, (_, position) => (position === index ? 1 : 0));
}

/** The statement's execution time in milliseconds, as the worker under the business's RLS context. */
async function executionMs(businessId: string, statement: SQL): Promise<number> {
  return await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => {
    const result = await tx.execute<{ "QUERY PLAN": Array<{ "Execution Time": number }> }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`);
    return result.rows[0]!["QUERY PLAN"][0]!["Execution Time"];
  });
}

describe.skipIf(!migrator)("knowledge search at a website's volume", () => {
  // A site of 120 pages at 25 chunks each, the size of a business that imported its website and help docs.
  // Set LOBBYSTACK_KNOWLEDGE_SEARCH_CHUNKS to try more, up to the largest plan's storage (about 12,000).
  const documents = 120;
  const chunksPerDocument = Math.max(1, Math.ceil(Number(process.env.LOBBYSTACK_KNOWLEDGE_SEARCH_CHUNKS ?? 3000) / documents));
  let businessId = "";

  beforeAll(async () => {
    businessId = await createBusiness();
    await migrator!.db.execute(sql`INSERT INTO knowledge_documents (business_id, source_type, title, source_url, status)
      SELECT ${businessId}, 'website', 'Page ' || page, 'https://example.com/page/' || page, 'indexed' FROM generate_series(1, ${documents}) page`);
    // About 1,800 characters a chunk. Words drawn with a skew, so the query's words appear in nearly every chunk as on a real
    // site: the most rows the keyword side must rank. Each subquery reads its outer row so it runs once per chunk.
    await migrator!.db.execute(sql`WITH vocabulary AS (
        SELECT string_to_array('call calls cost costs price plan plans month minute minutes receptionist business phone answer customer booking appointment calendar hours website number message team agent voice support setup forward missed lead service schedule caller integration knowledge page question transfer staff dashboard account billing trial included extra language email text chat widget', ' ')
          || array(SELECT 'word' || n FROM generate_series(1, 3000) n) AS words
      )
      INSERT INTO knowledge_chunks (business_id, document_id, sequence, content, content_hash, embedding, embedding_fingerprint, embedding_status)
      SELECT d.business_id, d.id, chunk,
        (SELECT array_to_string(array_agg(v.words[1 + floor(power(random(), 3) * cardinality(v.words))::int + 0 * word]), ' ') FROM vocabulary v, generate_series(1, 260) word WHERE d.id IS NOT NULL),
        md5(d.id::text || chunk),
        (SELECT array_agg(random() - 0.5 + 0 * dimension)::vector FROM generate_series(1, ${DIMENSIONS}) dimension WHERE d.id IS NOT NULL),
        'volume-test', 'completed'
      FROM knowledge_documents d CROSS JOIN generate_series(1, ${chunksPerDocument}) chunk
      WHERE d.business_id = ${businessId}`);
    await migrator!.db.execute(sql`ANALYZE knowledge_chunks`);
  }, 300_000);

  it("keeps each side of a search well under its 2 s statement timeout", async () => {
    const scope = { businessId, agentId: null };
    const keyword = keywordSearchStatement(scope, knowledgeQueryTerms("How much does a call cost per month?"))!;
    const semantic = semanticSearchStatement(scope, axis(0), "volume-test");
    // The first run warms the cache, as the many searches before it do in production.
    await executionMs(businessId, keyword);
    await executionMs(businessId, semantic);
    const keywordMs = await executionMs(businessId, keyword);
    const semanticMs = await executionMs(businessId, semantic);
    console.info(`knowledge search over ${documents * chunksPerDocument} chunks: keyword ${keywordMs.toFixed(1)} ms, semantic ${semanticMs.toFixed(1)} ms`);
    expect(keywordMs).toBeLessThan(500);
    expect(semanticMs).toBeLessThan(500);

    const embeddings = { fingerprint: "volume-test", embed: async (values: string[]) => values.map(() => axis(0)) };
    const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "How much does a call cost per month?", agentId: null });
    expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
    expect(result.durationMs).toBeLessThan(1000);
  }, 60_000);
});

describe.skipIf(!migrator)("knowledge search across languages", () => {
  const pricing = "Plans and pricing. The Basic plan is 30 dollars a month and includes 100 answered calls. Each extra call is 50 cents.";
  const hours = "Opening hours. We answer the phone from 9 am to 5 pm, Monday to Friday.";
  const parking = "Parking. Visitors can park behind the building at no charge.";
  let businessId = "";
  const titles = new Map<string, string>();

  beforeAll(async () => {
    businessId = await createBusiness();
    for (const [index, [title, text]] of ([["Pricing", pricing], ["Hours", hours], ["Parking", parking]] as const).entries()) {
      const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title, sourceUrl: `https://example.com/${title.toLowerCase()}`, status: "processing" }).returning({ id: knowledgeDocuments.id });
      titles.set(document!.id, title);
      // The real write path, as the worker: the trigger from migration 0227 fills each chunk's words.
      await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text, embeddings: [axis(index)], embeddingFingerprint: "language-test" });
    }
  }, 60_000);

  it("answers a French question from English content when embeddings answer and no keyword matches", async () => {
    const query = "Combien coûte un appel ?";
    const keywordRows = await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => (await tx.execute(keywordSearchStatement({ businessId, agentId: null }, knowledgeQueryTerms(query))!)).rows);
    expect(keywordRows).toEqual([]);

    // The provider places the question beside the pricing page, as a multilingual embedding model does.
    const embeddings = { fingerprint: "language-test", embed: async (values: string[]) => values.map(() => axis(0).map((value, position) => value + (position === 1 ? 0.2 : 0))) };
    const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query, agentId: null });
    expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
    expect(result.matches.map((match) => titles.get(match.documentId))).toEqual(["Pricing", "Hours", "Parking"]);
    expect(result.matches[0]!.content).toContain("50 cents");
  });

  it("records knowledge.search_executed from a call's search, as the worker under RLS", async () => {
    await migrator!.db.update(businesses).set({ telemetryEnabled: true }).where(eq(businesses.id, businessId));
    const callId = randomUUID();
    const embeddings = { fingerprint: "language-test", embed: async (values: string[]) => values.map(() => axis(1)) };
    await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "When do you answer the phone?", agentId: null, callId });

    const events = await migrator!.db.select({ distinctId: productEvents.distinctId, properties: productEvents.properties }).from(productEvents)
      .where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "knowledge.search_executed")));
    expect(events).toEqual([{
      distinctId: `system:business:${businessId}`,
      properties: expect.objectContaining({ mode: "hybrid", outcome: "found", resultCount: 3, durationMs: expect.any(Number), fallbackUsed: false, callId, businessId }),
    }]);
    expect(events[0]!.properties).not.toHaveProperty("keywordFailure");
    expect(JSON.stringify(events[0]!.properties)).not.toContain("phone");
  });

  it("keeps each chunk's words current and still finds a chunk written before they were stored", async () => {
    const stored = await migrator!.db.execute<{ current: boolean }>(sql`SELECT bool_and(search_vector = to_tsvector('simple', content)) AS current FROM knowledge_chunks WHERE business_id = ${businessId}`);
    expect(stored.rows[0]!.current).toBe(true);

    const [parkingChunk] = await migrator!.db.select({ id: knowledgeChunks.id }).from(knowledgeChunks).innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId)).where(and(eq(knowledgeChunks.businessId, businessId), eq(knowledgeDocuments.title, "Parking")));
    await migrator!.db.update(knowledgeChunks).set({ content: "Parking. Bicycles go in the rack by the front door." }).where(eq(knowledgeChunks.id, parkingChunk!.id));
    const updated = await migrator!.db.execute<{ words: string }>(sql`SELECT search_vector::text AS words FROM knowledge_chunks WHERE id = ${parkingChunk!.id}`);
    expect(updated.rows[0]!.words).toContain("'bicycles'");

    // A chunk from before migration 0227 that its backfill skipped. The trigger runs only when content changes.
    await migrator!.db.update(knowledgeChunks).set({ searchVector: null }).where(eq(knowledgeChunks.id, parkingChunk!.id));
    const cleared = await migrator!.db.select({ words: knowledgeChunks.searchVector }).from(knowledgeChunks).where(eq(knowledgeChunks.id, parkingChunk!.id));
    expect(cleared).toEqual([{ words: null }]);
    const result = await searchKnowledgeEvidence({ db: worker!.db }, { businessId, query: "Where do bicycles go?", agentId: null });
    expect(result).toMatchObject({ mode: "keyword", outcome: "found" });
    expect(result.matches[0]!.content).toContain("Bicycles");
  });
});
