import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, createDatabaseClient, knowledgeChunks, knowledgeDocuments, knowledgeSnippets, outboxMessages, productEvents, withBusinessTransaction } from "@lobbystack/db";

import { knowledgeQueryTerms } from "../knowledgeRanking";
import { chunkText, createKnowledgeSnippetInTransaction, flushKnowledgeSearchTelemetry, indexDocumentText, keywordSearchStatement, searchAgentKnowledge, searchKnowledgeEvidence, semanticSearchStatement, updateKnowledgeSnippetInTransaction } from "./knowledge";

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
  await flushKnowledgeSearchTelemetry();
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
    // The fastest of several runs: a slow plan is slow on every run, while a busy CI runner only slows some of them.
    const fastest = async (runs: number, measure: () => Promise<number>) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < runs; run += 1) best = Math.min(best, await measure());
      return best;
    };
    const keywordMs = await fastest(5, () => executionMs(businessId, keyword));
    const semanticMs = await fastest(5, () => executionMs(businessId, semantic));
    console.info(`knowledge search over ${documents * chunksPerDocument} chunks: keyword ${keywordMs.toFixed(1)} ms, semantic ${semanticMs.toFixed(1)} ms`);
    expect(keywordMs).toBeLessThan(500);
    expect(semanticMs).toBeLessThan(500);

    const embeddings = { fingerprint: "volume-test", embed: async (values: string[]) => values.map(() => axis(0)) };
    const searchMs = await fastest(3, async () => {
      const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "How much does a call cost per month?", agentId: null });
      expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
      return result.durationMs;
    });
    expect(searchMs).toBeLessThan(1000);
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

  it("answers a French question on keywords alone through its English restatement", async () => {
    // As when the query's embedding times out: the French words match nothing in English content.
    const result = await searchKnowledgeEvidence({ db: worker!.db }, { businessId, query: "Combien coûte un appel ?", restatements: ["How much does a call cost?"], agentId: null });
    expect(result).toMatchObject({ mode: "keyword", outcome: "found" });
    expect(titles.get(result.matches[0]!.documentId)).toBe("Pricing");
  });

  it("records knowledge.search_executed from a call's search, as the worker under RLS", async () => {
    await flushKnowledgeSearchTelemetry();
    await migrator!.db.update(businesses).set({ telemetryEnabled: true }).where(eq(businesses.id, businessId));
    const callId = randomUUID();
    const embeddings = { fingerprint: "language-test", embed: async (values: string[]) => values.map(() => axis(1)) };
    await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "When do you answer the phone?", agentId: null, callId });

    let events: Array<{ distinctId: string; properties: unknown }> = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      events = await migrator!.db.select({ distinctId: productEvents.distinctId, properties: productEvents.properties }).from(productEvents)
        .where(and(eq(productEvents.businessId, businessId), eq(productEvents.name, "knowledge.search_executed")));
      if (events.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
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

describe.skipIf(!migrator)("knowledge search across files that share a heading", () => {
  let businessId = "";

  beforeAll(async () => {
    businessId = await createBusiness();
    for (const [index, topic] of ["parking", "insurance", "payments", "cancellations", "referrals", "new patients"].entries()) {
      const text = `## Introduction\nThis guide covers ${topic} at the clinic, for patients and their families.`;
      const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "upload", title: `${topic}.pdf`, status: "processing" }).returning({ id: knowledgeDocuments.id });
      await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text, embeddings: [axis(index)], embeddingFingerprint: "heading-test" });
    }
  }, 60_000);

  it("returns every file once no other passage matched", async () => {
    const embeddings = { fingerprint: "heading-test", embed: async (values: string[]) => values.map(() => axis(0)) };
    const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "What does the guide cover for patients?", agentId: null });
    expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
    expect(result.matches).toHaveLength(6);
    expect(new Set(result.matches.map((match) => match.documentId)).size).toBe(6);
  });
});

// Function words a sentence embedding gives little weight, and words it
// places beside "price".
const FUNCTION_WORDS = new Set("a an and are at be by can do does for from how in is it its much of on or per the to what with you your".split(" "));
const PRICE_WORDS = new Set(["price", "pricing", "cost", "dollar", "cent", "fee", "rate", "charge", "pay"]);

/**
 * A deterministic stand-in for an embedding model: each content word adds
 * weight to one axis, with plurals folded and price words on one axis, so
 * "30 dollars per month" sits near "what does it cost per month" as it does
 * for a real model.
 */
function bagOfWords(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const raw of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (FUNCTION_WORDS.has(raw)) continue;
    const singular = raw.length > 3 && raw.endsWith("s") ? raw.slice(0, -1) : raw;
    const word = PRICE_WORDS.has(singular) ? "price" : singular === "monthly" ? "month" : singular;
    let hash = 2166136261;
    for (const character of word) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619) >>> 0;
    vector[hash % DIMENSIONS]! += 1;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((value) => value / length);
}

// Industry pages that each answer the price question in a short FAQ, as many
// sites have: three sections each, so three chunks a page.
const INDUSTRIES = [
  ["dental-clinics", "dental clinics", "patients", "cleanings and emergency visits"],
  ["law-firms", "law firms", "clients", "consultations"],
  ["plumbers", "plumbers", "homeowners", "repair visits"],
  ["hair-salons", "hair salons", "clients", "cuts and colour appointments"],
  ["veterinary-clinics", "veterinary clinics", "pet owners", "checkups and vaccinations"],
  ["real-estate-agencies", "real estate agencies", "buyers and sellers", "showings"],
  ["auto-repair-shops", "auto repair shops", "drivers", "repairs and inspections"],
  ["physiotherapy-clinics", "physiotherapy clinics", "patients", "assessments and treatments"],
  ["accounting-firms", "accounting firms", "clients", "tax appointments"],
  ["restaurants", "restaurants", "guests", "table reservations"],
  ["hotels", "hotels", "guests", "room bookings"],
  ["electricians", "electricians", "homeowners", "service calls"],
  ["hvac-companies", "HVAC companies", "homeowners", "furnace and air conditioning visits"],
  ["roofing-contractors", "roofing contractors", "homeowners", "roof inspections"],
  ["cleaning-services", "cleaning services", "customers", "house cleanings"],
  ["fitness-studios", "fitness studios", "members", "classes and personal training"],
  ["spas", "spas", "guests", "massages and treatments"],
  ["chiropractors", "chiropractors", "patients", "adjustments"],
  ["optometrists", "optometrists", "patients", "eye exams"],
  ["pharmacies", "pharmacies", "customers", "prescription refills"],
  ["insurance-brokers", "insurance brokers", "clients", "policy reviews"],
  ["property-managers", "property managers", "tenants", "maintenance requests"],
  ["moving-companies", "moving companies", "customers", "moving quotes"],
  ["landscapers", "landscapers", "homeowners", "lawn and garden visits"],
  ["pest-control", "pest control companies", "homeowners", "inspections and treatments"],
  ["tutoring-centres", "tutoring centres", "parents", "lessons"],
  ["daycares", "daycares", "parents", "tours and enrolment"],
  ["funeral-homes", "funeral homes", "families", "arrangements"],
  ["car-dealerships", "car dealerships", "shoppers", "test drives and service visits"],
  ["photography-studios", "photography studios", "clients", "photo sessions"],
] as const;

const PRICE_ANSWERS = [
  "Plans are billed per month and include a set number of calls. Most {name} start on the smallest plan; calls past the allowance cost a few cents a minute. See the pricing page for current rates.",
  "You pay one flat price per month for a set number of answered calls, with no setup fee. A call past your plan's calls costs a few cents a minute, and you can change plans at any time.",
  "It costs less per month than a part-time receptionist. Each plan includes a number of calls per month; extra calls cost a few cents a minute. The pricing page lists every plan.",
];

function industryPage(index: number, [, name, callers, bookings]: (typeof INDUSTRIES)[number]): string {
  return `# AI receptionist for ${name}

Answer every call from ${callers}, day and night. The receptionist books ${bookings}, takes messages and sends urgent calls to your team.

## What it does
It answers in your business's name, checks your calendar before it books, and texts ${callers} a confirmation. Calls it can't handle go to the person you choose.

## How much does it cost?
${PRICE_ANSWERS[index % PRICE_ANSWERS.length]!.replace("{name}", name)}`;
}

// One industry page with a longer FAQ, whose answers all speak of the cost per month.
const MEDICAL_PAGE = `# AI receptionist for medical practices

Answer every call from patients, day and night. The receptionist books appointments, takes prescription refill requests and sends urgent calls to the doctor on call.

## How much does it cost per month?
Medical practices pay one price per month for a set number of calls. Calls past the plan cost a few cents a minute.

## Does the monthly cost include after-hours calls?
Yes. Calls at night and on weekends cost the same per minute and count toward your calls per month.

## What does it cost per month for several locations?
Each location gets its own phone number. The cost per month depends on the calls all your locations take together.

## Can it cost less in a quiet month?
Your plan's price per month stays the same. Move to a smaller plan before the next month starts if you expect fewer calls.`;

const PRICING_PAGE = `# Pricing

Every plan is billed per month, and you can change or cancel it at any time.

## Small office
30 dollars per month. Includes 100 answered calls per month, one phone number and website chat.

## Busy office
80 dollars per month. Includes 400 answered calls per month, three phone numbers and calendar booking.

## Calls past your plan
Each extra call costs 25 cents. Unused calls don't carry over to the next month.

## How much does a call cost?
A call your plan includes costs nothing more. A longer call still counts as one call.`;

describe.skipIf(!migrator)("knowledge search on a site that repeats a price FAQ", () => {
  let businessId = "";
  const urls = new Map<string, string>();

  beforeAll(async () => {
    businessId = await createBusiness();
    const pages: Array<[url: string, title: string, text: string]> = [
      ...INDUSTRIES.map((industry, index): [string, string, string] => [`https://example.com/solutions/${industry[0]}`, `AI receptionist for ${industry[1]}`, industryPage(index, industry)]),
      ["https://example.com/solutions/medical-practices", "AI receptionist for medical practices", MEDICAL_PAGE],
      ["https://example.com/pricing", "Pricing", PRICING_PAGE],
      ["https://example.com/blog/pricing", "Our prices, explained", "# Our prices, explained\n\nWhy we bill per month, and what a call costs us to answer."],
    ];
    for (const [url, title, text] of pages) {
      const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title, sourceUrl: url, status: "processing" }).returning({ id: knowledgeDocuments.id });
      urls.set(document!.id, url);
      await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text, embeddings: chunkText(text).map(bagOfWords), embeddingFingerprint: "price-faq-test" });
    }
  }, 120_000);

  it("ranks the pricing page in the top three and gives no page more than two places", async () => {
    const embeddings = { fingerprint: "price-faq-test", embed: async (values: string[]) => values.map(bagOfWords) };
    const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "How much does it cost per month?", agentId: null });
    expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
    const ranked = result.matches.map((match) => urls.get(match.documentId));
    expect(ranked).toHaveLength(6);
    expect(ranked.slice(0, 3)).toContain("https://example.com/pricing");
    const perPage = new Map<string | undefined, number>();
    for (const url of ranked) perPage.set(url, (perPage.get(url) ?? 0) + 1);
    expect(Math.max(...perPage.values())).toBeLessThanOrEqual(2);
  });

  it("puts the pricing page first for a price question in another language than the site", async () => {
    const embeddings = { fingerprint: "price-faq-test", embed: async (values: string[]) => values.map(bagOfWords) };
    const result = await searchKnowledgeEvidence({ db: worker!.db, embeddings }, { businessId, query: "Combien coûte un appel ?", agentId: null });
    expect(result).toMatchObject({ mode: "hybrid", outcome: "found" });
    expect(urls.get(result.matches[0]!.documentId)).toBe("https://example.com/pricing");
  });

  it("reads the pricing page's first passages for a price question without embeddings, and no blog post", async () => {
    const result = await searchKnowledgeEvidence({ db: worker!.db }, { businessId, query: "Combien coûte un appel ?", agentId: null });
    expect(result).toMatchObject({ mode: "keyword", outcome: "found" });
    expect(result.matches.map((match) => urls.get(match.documentId))).toEqual(["https://example.com/pricing", "https://example.com/pricing"]);
    expect(result.matches[0]!.content).toContain("# Pricing");
  });
});

describe.skipIf(!migrator)("keyword search weighs rare terms", () => {
  it("ranks the one passage with a rare term above pages that repeat the business's name", async () => {
    const businessId = await createBusiness();
    const pages = [
      ...Array.from({ length: 12 }, (_, index) => [`Acme feature ${index}`, `Acme receptionist voice. Acme answers every call with a natural voice. Acme receptionist voice ${index}.`] as const),
      ["Phone setup", "Phone calls reach the model through an Elastic SIP trunk on your carrier."] as const,
    ];
    for (const [index, [title, text]] of pages.entries()) {
      const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title, sourceUrl: `https://acme.example/${index}`, status: "processing" }).returning({ id: knowledgeDocuments.id });
      await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text, embeddings: [axis(index)] });
    }
    const rows = await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, async (tx) => (await tx.execute<{ title: string }>(keywordSearchStatement({ businessId, agentId: null }, knowledgeQueryTerms("Does the Acme receptionist voice go through a SIP trunk?"))!)).rows);
    expect(rows[0]!.title).toBe("Phone setup");
    expect(rows).toHaveLength(13);
  });
});

describe.skipIf(!migrator)("entries by meaning", () => {
  it("finds an English FAQ for a French question, and never another business's entry", async () => {
    const businessId = await createBusiness();
    const otherBusinessId = await createBusiness();
    const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title: "Pricing", sourceUrl: "https://example.com/pricing", status: "processing" }).returning({ id: knowledgeDocuments.id });
    await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text: "Plans start at 30 dollars a month.", embeddings: [axis(0)], embeddingFingerprint: "entry-test" });
    const [roles] = await migrator!.db.insert(knowledgeSnippets).values({ businessId, title: "Partner team roles", content: "A partner console has three roles: owner, admin and member.", embedding: axis(7), embeddingFingerprint: "entry-test" }).returning();
    const [trial] = await migrator!.db.insert(knowledgeSnippets).values({ businessId, title: "Is there a free trial?", content: "Yes, 14 days.", embedding: axis(8), embeddingFingerprint: "entry-test" }).returning();
    const [foreign] = await migrator!.db.insert(knowledgeSnippets).values({ businessId: otherBusinessId, title: "Partner team roles", content: "Another business's roles.", embedding: axis(7), embeddingFingerprint: "entry-test" }).returning();
    const entries = [roles!, trial!, foreign!].map((row) => ({ id: row.id, title: row.title, content: row.content, priority: row.priority }));

    // The provider places the question on the roles entry's axis, as a multilingual model places a translation beside its source.
    const embeddings = { fingerprint: "entry-test", embed: async (values: string[]) => values.map(() => axis(7)) };
    const result = await searchAgentKnowledge({ db: worker!.db, embeddings }, { businessId, query: "Quels rôles peut avoir l'équipe d'un partenaire ?", entries });
    expect(result.matches[0]).toMatchObject({ kind: "entry", sourceId: roles!.id });
    expect(result.matches.map((match) => match.sourceId)).not.toContain(trial!.id);
    expect(result.matches.map((match) => match.sourceId)).not.toContain(foreign!.id);
  });

  it("asks the worker to embed an entry when it's written or its words change", async () => {
    const businessId = await createBusiness();
    const embedJobs = async () => (await migrator!.db.select({ id: outboxMessages.id }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "knowledge.reembedBusiness")))).length;
    const snippet = await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, (tx) => createKnowledgeSnippetInTransaction(tx, { businessId, title: "Parking", content: "Behind the building." }));
    expect(await embedJobs()).toBe(1);
    await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, (tx) => updateKnowledgeSnippetInTransaction(tx, { businessId, snippetId: snippet.id, priority: 3 }));
    expect(await embedJobs()).toBe(1);
    await withBusinessTransaction(worker!.db, { businessId, actorType: "worker" }, (tx) => updateKnowledgeSnippetInTransaction(tx, { businessId, snippetId: snippet.id, content: "Across the street." }));
    expect(await embedJobs()).toBe(2);
  });
});


describe.skipIf(!migrator)("a reranked lookup, as in written conversations", () => {
  const rerankFixture = async () => {
    const businessId = await createBusiness();
    const pages = [["Plans", "Starter costs 30 dollars a month."], ["Billing", "Open Settings, then Plan and billing, to manage billing."]] as const;
    for (const [index, [title, text]] of pages.entries()) {
      const [document] = await migrator!.db.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title, sourceUrl: `https://rerank.example/${index}`, status: "processing" }).returning({ id: knowledgeDocuments.id });
      await indexDocumentText({ db: worker!.db }, { businessId, documentId: document!.id, text, embeddings: [axis(index)] });
    }
    const [roles] = await migrator!.db.insert(knowledgeSnippets).values({ businessId, title: "Partner team roles", content: "Owners manage billing, admins manage businesses." }).returning();
    return { businessId, entries: [{ id: roles!.id, title: roles!.title, content: roles!.content, priority: 0 }] };
  };
  const query = "How do I manage billing?";

  it("returns what the reranker picked, in its order, passages and entries together", async () => {
    const { businessId, entries } = await rerankFixture();
    const reranker = { name: "fake", rerank: async ({ candidates }: { candidates: ReadonlyArray<{ title: string }> }) => [candidates.findIndex((candidate) => candidate.title === "Billing"), candidates.findIndex((candidate) => candidate.title === "Partner team roles")] };
    const result = await searchAgentKnowledge({ db: worker!.db, reranker }, { businessId, query, entries, rerank: true });
    expect(result.outcome).toBe("found");
    expect(result.matches.map((match) => match.title)).toEqual(["Billing", "Partner team roles"]);
  });

  it("keeps the search's own order when the reranker fails or is too slow, and doesn't rerank without being asked", async () => {
    const { businessId, entries } = await rerankFixture();
    const unranked = await searchAgentKnowledge({ db: worker!.db }, { businessId, query, entries });
    const failing = { name: "failing", rerank: async () => { throw new Error("rerank_http_500"); } };
    const slow = { name: "slow", rerank: ({ signal }: { signal?: AbortSignal }) => new Promise<number[]>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))) };
    const picky = { name: "picky", rerank: async () => [] };
    expect(await searchAgentKnowledge({ db: worker!.db, reranker: failing }, { businessId, query, entries, rerank: true })).toEqual(unranked);
    expect(await searchAgentKnowledge({ db: worker!.db, reranker: slow }, { businessId, query, entries, rerank: true })).toEqual(unranked);
    expect(await searchAgentKnowledge({ db: worker!.db, reranker: picky }, { businessId, query, entries })).toEqual(unranked);
  }, 15_000);

  it("keeps the search's own order when the reranker finds nothing that helps", async () => {
    const { businessId, entries } = await rerankFixture();
    const unranked = await searchAgentKnowledge({ db: worker!.db }, { businessId, query, entries });
    const picky = { name: "picky", rerank: async () => [] };
    expect(await searchAgentKnowledge({ db: worker!.db, reranker: picky }, { businessId, query, entries, rerank: true })).toEqual(unranked);
  });
});
