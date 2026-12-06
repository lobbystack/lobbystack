import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDatabaseClient } from "@lobbystack/db";
import { firecrawlDropsHiddenContent } from "@lobbystack/providers/crawling/firecrawl";

import { deleteBenchmarkBusinesses, indexBenchmarkCorpus, REPORT_HEADER, reportRow, runKnowledgeSearchCases, type BenchmarkReport } from "./benchmark";
import { knowledgeSearchCases } from "./cases.v1";
import { knowledgeSearchCorpus } from "./corpus";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("The knowledge search benchmark requires a dedicated local test database.");
  }
}
const owner = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
// Searches run as the worker role under RLS, as on a call.
const worker = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
worker?.pool.on("connect", (client) => { void client.query("set session authorization lobbystack_worker"); });

/**
 * The benchmark on keywords alone, as search runs when the query's embedding
 * fails, so it needs no embedding provider. The floors hold what the current
 * search reaches, so a change that loses answers fails here.
 * `pnpm knowledge:benchmark --hybrid` measures search with embeddings.
 */
describe.skipIf(!owner)("knowledge search benchmark, keywords only", () => {
  let businessId = "";
  let report: BenchmarkReport;

  beforeAll(async () => {
    // The Help Center as a website read returns it, illustrations included unless reads leave them out.
    const corpus = knowledgeSearchCorpus({ crawled: true, dropsHiddenContent: firecrawlDropsHiddenContent() });
    const context = { db: worker!.db };
    const indexed = await indexBenchmarkCorpus(context, { owner: owner!.db, pages: corpus.pages, entries: corpus.entries });
    businessId = indexed.businessId;
    report = await runKnowledgeSearchCases(context, { businessId, entries: indexed.entries, cases: knowledgeSearchCases });
    console.info(`${REPORT_HEADER}\n${reportRow("keyword", report)}`);
  }, 120_000);

  afterAll(async () => {
    if (owner && businessId) await deleteBenchmarkBusinesses(owner.db, [businessId]);
    await Promise.all([owner?.pool.end(), worker?.pool.end()]);
  }, 60_000);

  it("finds the answers it found before", () => {
    expect(report.recallAt6).toBeGreaterThanOrEqual(0.59);
    expect(report.mrr).toBeGreaterThanOrEqual(0.41);
  });

  // Reads keep what a page hides from screen readers, illustrations included, so their text can match; their sample prices must not answer a price question.
  it("returns no page code, and no illustration's sample prices", () => {
    expect(report.pageCodeResults).toBe(0);
    expect(report.forbiddenResults).toBe(0);
  });

  it("answers each search within its time", () => {
    expect(report.latencyP95Ms).toBeLessThan(1000);
  });
});
