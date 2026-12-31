import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DomainContext } from "./context";
import type { KnowledgePassage } from "../knowledgeRanking";

const mocks = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@lobbystack/db", async original => ({ ...(await original<typeof import("@lobbystack/db")>()), withBusinessTransaction: mocks.transaction }));
import { chunkText, connectionLimiter, embeddingInputsForChunk, searchKnowledgeEvidence, searchPhrasings } from "./knowledge";
import { countKnowledgeTokens, EMBEDDING_INPUT_MAX_BYTES, EMBEDDING_INPUT_TOKEN_BUDGET } from "../knowledgeRanking";

const primary: KnowledgePassage = { chunkId: "chunk", documentId: "document", title: "BAA", content: "Management", sourceUrl: "https://example.com/baa", sourceRevision: 3, sequence: 1 };
const adjacent: KnowledgePassage = { ...primary, chunkId: "adjacent", sequence: 2, content: "MNGT 10407 — Approches du management." };
const dialect = new PgDialect();
const statements: string[] = [];
let lexical: KnowledgePassage[];
let semantic: KnowledgePassage[];
let current: KnowledgePassage[];
let failAll: boolean;

beforeEach(() => {
  statements.length = 0;
  lexical = [primary]; semantic = [primary]; current = [primary, adjacent]; failAll = false;
  mocks.transaction.mockImplementation(async (_db, actor, callback) => {
    expect(actor.businessId).toBe("tenant-a");
    return callback({ execute: async (statement: Parameters<typeof dialect.sqlToQuery>[0]) => {
      const query = dialect.sqlToQuery(statement);
      statements.push(query.sql);
      if (query.sql.startsWith("SET")) return { rows: [] };
      if (failAll) throw new Error("database unavailable");
      expect(query.params).toContain("tenant-a");
      expect(query.sql).toContain("d.status = 'indexed' AND (d.active AND d.source_active");
      // Without an agent, the search reads as the default agent.
      expect(query.sql).toContain("a.is_default");
      if (query.sql.includes("BETWEEN")) return { rows: current };
      return { rows: query.sql.includes("<=>") ? semantic : lexical };
    } });
  });
});

function context(embed = vi.fn().mockResolvedValue([[0.1, 0.2]])): DomainContext {
  return { db: {} as never, embeddings: { embed } };
}
afterEach(() => vi.useRealTimers());

describe("knowledge evidence", () => {
  it("reserves primary evidence before expanding neighboring chunks", async () => {
    const content = Array.from({ length: 90 }, (_, index) => `detail${index}`).join(" ");
    lexical = semantic = Array.from({ length: 6 }, (_, index) => ({ ...primary, chunkId: `primary-${index}`, documentId: `document-${index}`, sourceUrl: `https://example.com/baa-${index}`, sequence: 1, content: `${content} ${index === 5 ? "MNGT 10407" : ""}` }));
    current = lexical.flatMap(row => [row, { ...row, chunkId: `${row.chunkId}-before`, sequence: 0, content }, { ...row, chunkId: `${row.chunkId}-after`, sequence: 2, content }]);
    const result = await searchKnowledgeEvidence(context(), { businessId: "tenant-a", query: "management" });
    expect(result.matches).toHaveLength(6);
    expect(result.matches.some(row => row.content.includes("MNGT 10407"))).toBe(true);
  });
  it("bounds a stalled embedding request and uses keyword results", async () => {
    vi.useFakeTimers();
    const result = searchKnowledgeEvidence(context(vi.fn().mockImplementation(() => new Promise(() => {}))), { businessId: "tenant-a", query: "management" });
    await vi.advanceTimersByTimeAsync(1801);
    expect(await result).toMatchObject({ mode: "keyword", outcome: "found" });
  });
  it("returns neighboring evidence with source revision and no generated answer", async () => {
    const result = await searchKnowledgeEvidence(context(), { businessId: "tenant-a", query: "management" });
    expect(result.outcome).toBe("found");
    expect(result.mode).toBe("hybrid");
    expect(result.matches[0]).toMatchObject({ sourceRevision: 3, supportingChunkIds: ["chunk", "adjacent"] });
    expect(result.matches[0]?.content).toContain("MNGT 10407");
    expect(statements.filter(value => value.includes("LIMIT 24"))).toHaveLength(2);
  });
  it("keeps keyword search when embeddings fail", async () => {
    const result = await searchKnowledgeEvidence(context(vi.fn().mockRejectedValue(new Error("private provider error"))), { businessId: "tenant-a", query: "MNGT 10407" });
    expect(result).toMatchObject({ mode: "keyword", outcome: "found", failure: "embedding_unavailable" });
    expect(JSON.stringify(result)).not.toContain("private provider error");
  });
  it("discards evidence deleted or revised while searches were running", async () => {
    current = [];
    const result = await searchKnowledgeEvidence(context(), { businessId: "tenant-a", query: "management" });
    expect(result).toMatchObject({ matches: [], outcome: "empty" });
  });
  it("distinguishes database failure from no evidence", async () => {
    failAll = true;
    expect(await searchKnowledgeEvidence(context(), { businessId: "tenant-a", query: "management" })).toMatchObject({ matches: [], outcome: "unavailable", failure: "search_unavailable" });
  });
  it("returns empty when both indexes have no matches", async () => {
    lexical = []; semantic = [];
    expect(await searchKnowledgeEvidence(context(), { businessId: "tenant-a", query: "unknown" })).toMatchObject({ matches: [], outcome: "empty" });
  });
  it("fuses multi-phrasing semantic and lexical searches into minimal transactions", async () => {
    mocks.transaction.mockClear();
    const embed = vi.fn().mockResolvedValue([[0.1, 0.2], [0.2, 0.3], [0.3, 0.4]]);
    const result = await searchKnowledgeEvidence(context(embed), {
      businessId: "tenant-a",
      query: "management",
      restatements: ["business administration", "leadership courses"],
    });
    expect(result.outcome).toBe("found");
    expect(result.mode).toBe("hybrid");
    // 1 lexical tx + 1 fused semantic tx + 1 revision validation tx (instead of 7 separate search txs).
    expect(statements.filter(value => value.startsWith("SET"))).toHaveLength(3);
    expect(statements.filter(value => value.includes("unnest(ARRAY["))).toHaveLength(1);
  });
});

describe("knowledge chunk boundaries", () => {
  it("starts a new passage at a course heading instead of mixing adjacent courses", () => {
    const chunks = chunkText("## Marketing\nMARK 10100 Introduction to marketing.\n## Management\nMNGT 10407 Management fundamentals.");
    expect(chunks).toHaveLength(2);
    expect(chunks[1]).toBe("## Management\nMNGT 10407 Management fundamentals.");
    expect(chunkText("## Marketing MARK 10100. ## Management MNGT 10407.")).toHaveLength(2);
  });
  it("preserves headings and overlapping evidence", () => {
    const text = "# Programme BAA\n\n" + "Préparation. ".repeat(12) + "\n## Management\nMNGT 10407\nApproches du management.\n" + "Suite. ".repeat(20);
    const chunks = chunkText(text, { maxCharacters: 200, overlap: 80 });
    expect(chunks.every(chunk => chunk.length <= 200)).toBe(true);
    expect(chunks.some(chunk => chunk.includes("Management\nMNGT 10407"))).toBe(true);
    expect(chunks[0]).toContain("# Programme BAA\n");
  });
  it("handles blank text and rejects non-progressing sizes", () => {
    expect(chunkText("  \n ")).toEqual([]);
    expect(() => chunkText("hello", { maxCharacters: 0 })).toThrow();
  });
  it("splits by tokens when a caller allows chunks over the embedding input limit", () => {
    const text = "Notre clinique est ouverte du lundi au vendredi. ".repeat(4_000);
    const chunks = chunkText(text, { maxCharacters: 1_000_000, overlap: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => countKnowledgeTokens(chunk) <= EMBEDDING_INPUT_TOKEN_BUDGET)).toBe(true);
    expect(chunks.join(" ")).toBe(text.trim());
  });
  it("splits a stored chunk that exceeds the embedding input limit instead of truncating it", () => {
    const content = "ж".repeat(20_000);
    const inputs = embeddingInputsForChunk(content);
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.every(input => countKnowledgeTokens(input) <= EMBEDDING_INPUT_TOKEN_BUDGET)).toBe(true);
    expect(inputs.join("")).toBe(content);
  });
  it("keeps every input of a stored page with an inline image within the byte limit", () => {
    const image = "iVBORw0KGgoAAAANSUhEUgAA+/".repeat(2_000);
    const content = `# Contact\nCall us any weekday.\n![map](data:image/png;base64,${image})\nWe reply within a day.`;
    const inputs = embeddingInputsForChunk(content);
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.every(input => Buffer.byteLength(input, "utf8") <= EMBEDDING_INPUT_MAX_BYTES)).toBe(true);
    // Only whitespace at a cut is dropped.
    expect(inputs.join("").replace(/\s/g, "")).toBe(content.replace(/\s/g, ""));
  });
});

describe("searchPhrasings", () => {
  it("keeps the caller's words first, drops blank and repeated phrasings, and reads three at most", () => {
    expect(searchPhrasings(" Combien coûte un appel ? ", ["How much does a call cost?", "", "combien coûte un appel ?", "Call price", "Fourth"])).toEqual(["Combien coûte un appel ?", "How much does a call cost?", "Call price"]);
    expect(searchPhrasings("Hours?")).toEqual(["Hours?"]);
  });
});

describe("connectionLimiter", () => {
  it("runs at most the limit at once and starts the rest in order", async () => {
    const limit = connectionLimiter(2);
    let running = 0;
    let most = 0;
    const started: number[] = [];
    const task = (id: number) => limit(async () => {
      started.push(id);
      running += 1;
      most = Math.max(most, running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running -= 1;
      return id;
    });
    await expect(Promise.all([1, 2, 3, 4, 5].map(task))).resolves.toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
    expect(started).toEqual([1, 2, 3, 4, 5]);
  });

  it("frees a place when a task fails", async () => {
    const limit = connectionLimiter(1);
    await expect(limit(async () => { throw new Error("query failed"); })).rejects.toThrow("query failed");
    await expect(limit(async () => "next")).resolves.toBe("next");
  });
});
