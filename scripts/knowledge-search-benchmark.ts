// Runs the knowledge search benchmark (packages/domain/src/evals/knowledgeSearch)
// against a throwaway database and prints its numbers.
//
//   pnpm knowledge:benchmark                    keyword search only, as CI runs it
//   pnpm knowledge:benchmark --hybrid           with real embeddings (AI_EMBEDDING_* or OPENAI_API_KEY)
//   pnpm knowledge:benchmark --stored           pages as the LobbyStack business's index stored them, before page text was cleaned
//   pnpm knowledge:benchmark --cases            each case's place and top results
//   pnpm knowledge:benchmark --hybrid --phrasings <file>
//                                               with the restatements the agent's delegation model passes to
//                                               searchKnowledge for each question, kept in <file> between runs
//
// LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL names the database, which must be a
// local one named for tests. --cache <dir> keeps the corpus's embeddings
// between runs, keyed by text and model, so a rerun pays only for new chunks.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { agentModelId, liveDelegationEnvironment } from "@lobbystack/agent-core";
import { createDatabaseClient } from "@lobbystack/db";
import OpenAI from "openai";
import { z } from "zod";

import { SEARCH_KNOWLEDGE_DESCRIPTION, searchKnowledgeInput } from "../packages/agent-core/src/tools";
import { createEmbeddingProvider } from "@lobbystack/providers/ai/embeddingProvider";
import { createKnowledgeReranker } from "@lobbystack/providers/ai/knowledgeReranker";
import { firecrawlDropsHiddenContent } from "@lobbystack/providers/crawling/firecrawl";

import { deleteBenchmarkBusinesses, indexBenchmarkCorpus, REPORT_HEADER, reportRow, runKnowledgeSearchCases, type CorpusEmbedder } from "../packages/domain/src/evals/knowledgeSearch/benchmark";
import { knowledgeSearchCases } from "../packages/domain/src/evals/knowledgeSearch/cases.v1";
import { knowledgeSearchCorpus } from "../packages/domain/src/evals/knowledgeSearch/corpus";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1]; };

const url = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (!url) throw new Error("Set LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL to a dedicated local test database.");
const parsed = new URL(url);
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname) || !/test/i.test(parsed.pathname)) throw new Error("The benchmark writes a business and its knowledge: point it at a local test database.");

const owner = createDatabaseClient("lobbystack_migrator", { DATABASE_URL: url });
// Searches run as the worker role under RLS, as on a call.
const worker = createDatabaseClient("lobbystack_migrator", { DATABASE_URL: url });
worker.pool.on("connect", (client) => { void client.query("set session authorization lobbystack_worker"); });

const provider = flag("--hybrid") ? createEmbeddingProvider(process.env) : undefined;
if (flag("--hybrid") && !provider) throw new Error("--hybrid needs an embedding provider: set OPENAI_API_KEY or AI_EMBEDDING_API_KEY.");

function cachedEmbedder(): CorpusEmbedder | undefined {
  if (!provider) return undefined;
  const directory = option("--cache");
  const file = directory ? join(directory, `${createHash("sha256").update(provider.embeddingFingerprint).digest("hex").slice(0, 16)}.json`) : undefined;
  const cache: Record<string, number[]> = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, number[]> : {};
  const key = (text: string) => createHash("sha256").update(text).digest("hex");
  return {
    fingerprint: provider.embeddingFingerprint,
    async embed(texts) {
      const missing = [...new Set(texts.filter((text) => !cache[key(text)]))];
      for (let start = 0; start < missing.length; start += 512) {
        const batch = missing.slice(start, start + 512);
        const vectors = await provider.embed(batch);
        batch.forEach((text, index) => { cache[key(text)] = vectors[index]!; });
      }
      if (file && missing.length) {
        mkdirSync(directory!, { recursive: true });
        writeFileSync(file, JSON.stringify(cache));
      }
      return texts.map((text) => cache[key(text)]!);
    },
  };
}

/**
 * The restatements the delegation model writes for each question when it
 * calls searchKnowledge with the tool's real description and input, kept in
 * a file so reruns compare the same phrasings.
 */
async function modelRestatements(file: string): Promise<Map<string, string[]>> {
  const saved: Record<string, string[]> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]> : {};
  const missing = knowledgeSearchCases.filter((testCase) => !saved[testCase.question]);
  if (missing.length) {
    const environment = liveDelegationEnvironment(process.env);
    const { model } = agentModelId(environment);
    const client = new OpenAI({ apiKey: environment.AI_CHAT_API_KEY ?? process.env.OPENAI_API_KEY });
    const about = corpus.pages.find((page) => page.url === "https://lobbystack.com/about")!.markdown.split("\n\n").slice(0, 2).join(" ");
    for (const testCase of missing) {
      const response = await client.responses.create({
        model,
        reasoning: { effort: (environment.AI_CHAT_REASONING_EFFORT as "low" | undefined) ?? "low" },
        instructions: `You answer calls for LobbyStack. ${about}\nSpeak English unless the caller asks to switch or clearly speaks another language.\nLook up the caller's question with searchKnowledge.`,
        input: testCase.question,
        tools: [{ type: "function", name: "searchKnowledge", description: SEARCH_KNOWLEDGE_DESCRIPTION, parameters: z.toJSONSchema(searchKnowledgeInput) as Record<string, unknown>, strict: false }],
        tool_choice: { type: "function", name: "searchKnowledge" },
      });
      const call = response.output.find((item) => item.type === "function_call");
      const args = call && "arguments" in call ? searchKnowledgeInput.safeParse(JSON.parse(call.arguments)) : undefined;
      saved[testCase.question] = args?.success ? args.data.restatements ?? [] : [];
    }
    writeFileSync(file, JSON.stringify(saved, null, 1));
  }
  return new Map(knowledgeSearchCases.map((testCase) => [testCase.id, saved[testCase.question] ?? []]));
}

// --rerank reranks as written conversations do, with AI_RERANK_* (--rerank-model and --rerank-provider override them).
const rerankUsage = { searches: 0, inputTokens: 0, outputTokens: 0 };
const baseReranker = flag("--rerank") ? createKnowledgeReranker({ ...process.env, ...(option("--rerank-model") ? { AI_RERANK_MODEL: option("--rerank-model") } : {}), ...(option("--rerank-provider") ? { AI_RERANK_PROVIDER: option("--rerank-provider") } : {}) }) : undefined;
const reranker = baseReranker && { name: baseReranker.name, rerank: (input: Parameters<typeof baseReranker.rerank>[0]) => baseReranker.rerank({ ...input, onUsage: (usage) => { rerankUsage.searches += 1; rerankUsage.inputTokens += usage.inputTokens; rerankUsage.outputTokens += usage.outputTokens; } }) };
if (flag("--rerank") && !reranker) throw new Error("--rerank needs a reranker: set OPENAI_API_KEY or AI_RERANK_*.");
const context = { db: worker.db, ...(provider ? { embeddings: { fingerprint: provider.embeddingFingerprint, embed: (values: string[]) => provider.embed(values) } } : {}), ...(reranker ? { reranker } : {}) };
const stored = flag("--stored");
// The pages as a website read returns them today, or as the business's index stored them before reads were cleaned.
const corpus = knowledgeSearchCorpus({ crawled: true, dropsHiddenContent: stored ? false : firecrawlDropsHiddenContent() });
const embedder = cachedEmbedder();
const { businessId, entries } = await indexBenchmarkCorpus(context, { owner: owner.db, pages: corpus.pages, entries: corpus.entries, ...(embedder ? { embedder } : {}), cleanPages: !stored });
try {
  const phrasingsFile = option("--phrasings");
  const restatements = phrasingsFile ? await modelRestatements(phrasingsFile) : undefined;
  const report = await runKnowledgeSearchCases(context, { businessId, entries, cases: knowledgeSearchCases, ...(restatements ? { restatements } : {}), rerank: Boolean(reranker) });
  const label = option("--label") ?? `${provider ? "hybrid" : "keyword"}${stored ? ", stored pages" : ""}${restatements ? ", restatements" : ""}${reranker ? `, ${reranker.name}` : ""}`;
  console.log(REPORT_HEADER);
  console.log(reportRow(label, report));
  console.log(`\nBy category: ${Object.entries(report.byCategory).map(([category, entry]) => `${category} ${(entry.recall * 100).toFixed(0)}% of ${entry.cases}`).join(", ")}`);
  if (rerankUsage.searches) console.log(`Rerank tokens per search: ${Math.round(rerankUsage.inputTokens / rerankUsage.searches)} in, ${Math.round(rerankUsage.outputTokens / rerankUsage.searches)} out, over ${rerankUsage.searches} searches`);
  if (flag("--cases")) {
    for (const result of report.cases) {
      console.log(`\n${result.rank ? `#${result.rank}` : "miss"} ${result.id} (${Math.round(result.durationMs)} ms${result.pageCode ? `, ${result.pageCode} code` : ""}${result.decorative ? `, ${result.decorative} art` : ""})`);
      if (restatements?.get(result.id)?.length) console.log(`    restated: ${restatements.get(result.id)!.join(" | ")}`);
      for (const line of result.top) console.log(`    ${line}`);
    }
  }
  const output = option("--json");
  if (output) writeFileSync(output, JSON.stringify({ label, ...report }, null, 1));
} finally {
  await deleteBenchmarkBusinesses(owner.db, [businessId]);
  await Promise.all([owner.pool.end(), worker.pool.end()]);
}
