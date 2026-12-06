import { randomUUID } from "node:crypto";

import { inArray, sql } from "drizzle-orm";

import { businesses, knowledgeDocuments, knowledgeSnippets, type Database } from "@lobbystack/db";
import { cleanPageMarkdown } from "@lobbystack/providers/crawling/pageMarkdown";

import type { DomainContext } from "../../server/context";
import { chunkText, indexDocumentText, searchAgentKnowledge } from "../../server/knowledge";
import { knowledgeEntryEmbeddingText, type KnowledgeLookupMatch } from "../../knowledgeRanking";
import type { KnowledgeSearchCase } from "./cases.v1";
import { isDecorativeText, PAGE_CODE_MARKERS, type BenchmarkEntry, type BenchmarkPage } from "./corpus";

/** Embeds the corpus's chunks. The benchmark's own, so a cache can skip texts it embedded before. */
export type CorpusEmbedder = { fingerprint: string; embed(texts: string[]): Promise<number[][]> };

export type BenchmarkCaseResult = {
  id: string;
  category: KnowledgeSearchCase["category"];
  /** The 1-based place the last answer group was first met, or null when one wasn't. */
  rank: number | null;
  pageCode: number;
  decorative: number;
  forbidden: number;
  results: number;
  durationMs: number;
  top: string[];
};

export type BenchmarkReport = {
  cases: BenchmarkCaseResult[];
  answerable: number;
  recallAt6: number;
  mrr: number;
  /** Results that hold page code or an illustration's text, out of all results. */
  junkRate: number;
  pageCodeResults: number;
  decorativeResults: number;
  forbiddenResults: number;
  results: number;
  /** The share of questions with no answer in the corpus that got no result at all. */
  noAnswerEmpty: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  byCategory: Record<string, { cases: number; recall: number }>;
};

/** Text compared without case, Markdown escapes or extra spaces, so "\$49" in a docs page matches "$49". */
function normalized(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!$|<>])/g, "$1").replace(/\s+/g, " ").toLowerCase();
}

export function scoreCase(testCase: KnowledgeSearchCase, matches: Array<Pick<KnowledgeLookupMatch, "text" | "title">>, durationMs: number): BenchmarkCaseResult {
  const texts = matches.map((match) => normalized(`${match.title}\n${match.text}`));
  const places = testCase.answers.map((group) => {
    const index = texts.findIndex((text) => group.some((answer) => text.includes(normalized(answer))));
    return index === -1 ? null : index + 1;
  });
  const rank = testCase.answers.length && places.every((place) => place !== null) ? Math.max(...(places as number[])) : null;
  return {
    id: testCase.id,
    category: testCase.category,
    rank,
    pageCode: matches.filter((match) => PAGE_CODE_MARKERS.test(match.text)).length,
    decorative: matches.filter((match) => isDecorativeText(match.text)).length,
    forbidden: matches.filter((match) => (testCase.forbidden ?? []).some((text) => normalized(match.text).includes(normalized(text)))).length,
    results: matches.length,
    durationMs,
    top: matches.map((match) => `${match.title.slice(0, 60)}: ${match.text.replace(/\s+/g, " ").slice(0, 90)}`),
  };
}

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!;
}

export function summarize(cases: BenchmarkCaseResult[], knowledgeCases: KnowledgeSearchCase[]): BenchmarkReport {
  const answerableIds = new Set(knowledgeCases.filter((testCase) => testCase.answers.length).map((testCase) => testCase.id));
  const answerable = cases.filter((result) => answerableIds.has(result.id));
  const results = cases.reduce((sum, result) => sum + result.results, 0);
  const pageCodeResults = cases.reduce((sum, result) => sum + result.pageCode, 0);
  const decorativeResults = cases.reduce((sum, result) => sum + result.decorative, 0);
  const byCategory: BenchmarkReport["byCategory"] = {};
  for (const result of answerable) {
    const entry = byCategory[result.category] ?? { cases: 0, recall: 0 };
    entry.cases += 1;
    entry.recall += result.rank !== null ? 1 : 0;
    byCategory[result.category] = entry;
  }
  for (const entry of Object.values(byCategory)) entry.recall /= entry.cases;
  return {
    cases,
    answerable: answerable.length,
    recallAt6: answerable.filter((result) => result.rank !== null).length / Math.max(1, answerable.length),
    mrr: answerable.reduce((sum, result) => sum + (result.rank ? 1 / result.rank : 0), 0) / Math.max(1, answerable.length),
    junkRate: (pageCodeResults + decorativeResults) / Math.max(1, results),
    pageCodeResults,
    decorativeResults,
    forbiddenResults: cases.reduce((sum, result) => sum + result.forbidden, 0),
    results,
    noAnswerEmpty: cases.filter((result) => !answerableIds.has(result.id) && result.results === 0).length / Math.max(1, cases.length - answerable.length),
    latencyP50Ms: percentile(cases.map((result) => result.durationMs), 0.5),
    latencyP95Ms: percentile(cases.map((result) => result.durationMs), 0.95),
    byCategory,
  };
}

/**
 * Indexes the corpus for a new business the way a website read does (the
 * page's text cleaned as the worker cleans it, then chunked, embedded and
 * stored), adds the business's entries, and returns the business's id.
 * Without an embedder, chunks get placeholder vectors and search runs on
 * keywords alone, as when the query's embedding fails. `owner` writes the
 * business and its rows; indexing runs as `context`.
 */
export async function indexBenchmarkCorpus(context: DomainContext, input: { owner: Database; pages: BenchmarkPage[]; entries: BenchmarkEntry[]; embedder?: CorpusEmbedder; cleanPages?: boolean }): Promise<{ businessId: string; entries: BenchmarkEntry[] }> {
  const businessId = randomUUID();
  // A self-hosted business has no knowledge storage limit, so the whole corpus fits.
  await input.owner.insert(businesses).values({ id: businessId, slug: `knowledge-benchmark-${businessId}`, name: "LobbyStack", timezone: "America/Toronto", businessType: "other", telemetryEnabled: false, deploymentMode: "self_host" });
  const pages = input.pages.map((page) => ({ ...page, text: input.cleanPages === false ? page.markdown.trim() : cleanPageMarkdown(page.markdown) })).filter((page) => page.text);
  const documents = await input.owner.insert(knowledgeDocuments).values(pages.map((page) => ({ businessId, sourceType: "website", title: page.title, sourceUrl: page.url, status: "processing" }))).returning({ id: knowledgeDocuments.id, sourceUrl: knowledgeDocuments.sourceUrl });
  const chunks = pages.map((page) => chunkText(page.text));
  const vectors = input.embedder ? await input.embedder.embed(chunks.flat()) : null;
  let offset = 0;
  for (const [index, page] of pages.entries()) {
    const count = chunks[index]!.length;
    const embeddings = vectors ? vectors.slice(offset, offset + count) : chunks[index]!.map(() => placeholderVector);
    offset += count;
    const document = documents.find((row) => row.sourceUrl === page.url)!;
    await indexDocumentText(context, { businessId, documentId: document.id, text: page.text, embeddings, ...(input.embedder ? { embeddingFingerprint: input.embedder.fingerprint } : {}) });
  }
  // Searches break ties by chunk id. Ids drawn from each chunk's page and place make two runs rank alike.
  await input.owner.execute(sql`UPDATE knowledge_chunks c SET id = md5(d.source_url || '#' || c.sequence)::uuid FROM knowledge_documents d WHERE d.id = c.document_id AND c.business_id = ${businessId}`);
  await input.owner.execute(sql`ANALYZE knowledge_chunks`);
  // Entries keep their database ids, which the agent's snapshot holds, and an embedding as the worker writes it.
  const entryVectors = input.embedder && input.entries.length ? await input.embedder.embed(input.entries.map(knowledgeEntryEmbeddingText)) : null;
  const entries = input.entries.length ? await input.owner.insert(knowledgeSnippets).values(input.entries.map((entry, index) => ({ businessId, title: entry.title, content: entry.content, priority: entry.priority, ...(entryVectors ? { embedding: entryVectors[index]!, embeddingFingerprint: input.embedder!.fingerprint } : {}) }))).returning({ id: knowledgeSnippets.id, title: knowledgeSnippets.title, content: knowledgeSnippets.content, priority: knowledgeSnippets.priority }) : [];
  return { businessId, entries };
}

const placeholderVector = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));

/** Asks every case the way the agent's searchKnowledge tool does, with the restatements given for it, and scores the results. */
export async function runKnowledgeSearchCases(context: DomainContext, input: { businessId: string; entries: BenchmarkEntry[]; cases: KnowledgeSearchCase[]; restatements?: ReadonlyMap<string, readonly string[]>; rerank?: boolean }): Promise<BenchmarkReport> {
  const results: BenchmarkCaseResult[] = [];
  // A process's first search opens connections and compiles code; a running agent has done both.
  await searchAgentKnowledge(context, { businessId: input.businessId, query: "warm up", entries: input.entries });
  for (const testCase of input.cases) {
    const startedAt = performance.now();
    const lookup = await searchAgentKnowledge(context, { businessId: input.businessId, query: testCase.question, restatements: input.restatements?.get(testCase.id) ?? [], entries: input.entries, rerank: input.rerank ?? false });
    results.push(scoreCase(testCase, lookup.matches, performance.now() - startedAt));
  }
  return summarize(results, input.cases);
}

export async function deleteBenchmarkBusinesses(db: Database, ids: string[]): Promise<void> {
  if (ids.length) await db.delete(businesses).where(inArray(businesses.id, ids));
}

/** The report's headline numbers as one Markdown table row. */
export function reportRow(label: string, report: BenchmarkReport): string {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  return `| ${label} | ${percent(report.recallAt6)} | ${report.mrr.toFixed(3)} | ${percent(report.noAnswerEmpty)} | ${percent(report.junkRate)} (${report.pageCodeResults} code, ${report.decorativeResults} art) | ${report.forbiddenResults} | ${Math.round(report.latencyP50Ms)} / ${Math.round(report.latencyP95Ms)} ms |`;
}

export const REPORT_HEADER = "| Run | recall@6 | MRR | No answer, empty | Junk results | Art prices quoted | Latency p50 / p95 |\n| --- | --- | --- | --- | --- | --- | --- |";
