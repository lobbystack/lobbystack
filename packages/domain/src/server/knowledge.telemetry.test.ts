import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recordProductEvent: vi.fn(),
  withBusinessTransaction: vi.fn(),
}));

vi.mock("@lobbystack/db", async (original) => ({
  ...(await original<typeof import("@lobbystack/db")>()),
  withBusinessTransaction: mocks.withBusinessTransaction,
}));

vi.mock("../authz", async (original) => ({
  ...(await original<typeof import("../authz")>()),
  requireBusinessMembership: vi.fn(async () => undefined),
}));

vi.mock("./productEvents", () => ({ recordProductEvent: mocks.recordProductEvent, recordProductEventBestEffort: mocks.recordProductEvent }));

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { validateTelemetryEvent } from "@lobbystack/telemetry";

import { indexDocumentText, refreshBusinessSnapshot, searchAgentKnowledge, searchKnowledgeEvidence } from "./knowledge";

const context = { db: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordProductEvent.mockResolvedValue("event_1");
});

describe("knowledge indexing telemetry", () => {
  it("records knowledge.document_indexed only after the indexing transaction commits", async () => {
    mocks.withBusinessTransaction.mockResolvedValue({ chunkCount: 2, indexed: true, documentId: "doc_1" });

    await expect(indexDocumentText(context, { businessId: "biz_1", documentId: "doc_1", text: "hello", embeddings: [[0.1]] })).resolves.toEqual({ chunkCount: 2 });

    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, expect.objectContaining({
      name: "knowledge.document_indexed",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
      properties: { documentId: "doc_1" },
    }));
    expect(mocks.withBusinessTransaction.mock.invocationCallOrder[0]).toBeLessThan(mocks.recordProductEvent.mock.invocationCallOrder[0]!);
  });

  it("does not record knowledge.document_indexed when the document was cancelled or not indexed", async () => {
    mocks.withBusinessTransaction.mockResolvedValue({ chunkCount: 0, indexed: false, documentId: "doc_1" });

    await expect(indexDocumentText(context, { businessId: "biz_1", documentId: "doc_1", text: "hello", embeddings: [[0.1]] })).resolves.toEqual({ chunkCount: 0 });

    expect(mocks.recordProductEvent).not.toHaveBeenCalled();
  });
});

describe("knowledge search telemetry", () => {
  /** Runs each search transaction against a stand-in whose statements answer with `execute`. */
  function searchTransactions(execute: (statement: unknown) => Promise<{ rows: unknown[] }>) {
    mocks.withBusinessTransaction.mockImplementation(async (_db: unknown, _actor: unknown, callback: (tx: unknown) => Promise<unknown>) => await callback({ execute }));
  }

  it("records knowledge.search_executed as the worker with the search's mode, outcome, count, duration and fallback", async () => {
    searchTransactions(async () => ({ rows: [] }));

    const result = await searchKnowledgeEvidence(context, { businessId: "biz_1", query: "Combien coûte un appel ?", callId: "call_1" });

    expect(result).toMatchObject({ mode: "keyword", outcome: "empty" });
    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, {
      name: "knowledge.search_executed",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
      actorType: "worker",
      properties: { mode: "keyword", outcome: "empty", resultCount: 0, durationMs: expect.any(Number), fallbackUsed: true, semanticFailure: "embedding_unavailable", callId: "call_1" },
    });
    const { properties } = mocks.recordProductEvent.mock.calls[0]![1];
    expect(Number.isInteger(properties.durationMs)).toBe(true);
    expect(JSON.stringify(properties)).not.toContain("appel");
    expect(validateTelemetryEvent({ name: "knowledge.search_executed", businessId: "biz_1", deploymentMode: "cloud", properties })).toEqual({ ok: true, missing: [] });
  });

  it("names a side's statement timeout without the failed query's text", async () => {
    const timeout = Object.assign(new Error("Failed query: SELECT ... params: coûte,appel"), { cause: Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }) });
    searchTransactions(async () => { throw timeout; });
    const embeddings = { fingerprint: "test", embed: async (values: string[]) => values.map(() => [0.1, 0.2]) };

    await searchKnowledgeEvidence({ ...context, embeddings }, { businessId: "biz_1", query: "Combien coûte un appel ?" });

    const { properties } = mocks.recordProductEvent.mock.calls[0]![1];
    expect(properties).toMatchObject({ mode: "keyword", outcome: "unavailable", fallbackUsed: true, keywordFailure: "statement_timeout", semanticFailure: "statement_timeout" });
    expect(JSON.stringify(properties)).not.toContain("appel");
  });

  it("logs a warning with the side and reason when a side of the search fails, never the question", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const timeout = Object.assign(new Error("Failed query: SELECT ... params: coûte,appel"), { code: "57014" });
      // The keyword statement times out; the embedding side's statement answers.
      const dialect = new PgDialect();
      searchTransactions(async (statement) => {
        if (dialect.sqlToQuery(statement as SQL).sql.includes("to_tsquery")) throw timeout;
        return { rows: [] };
      });
      const embeddings = { fingerprint: "test", embed: async (values: string[]) => { await Promise.resolve(); return values.map(() => [0.1, 0.2]); } };

      await searchKnowledgeEvidence({ ...context, embeddings }, { businessId: "biz_1", query: "Combien coûte un appel ?" });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("knowledge.search_side_failed", { businessId: "biz_1", side: "keyword", reason: "statement_timeout", mode: "hybrid", outcome: "empty" });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("appel");
    } finally {
      warn.mockRestore();
    }
  });

  it("doesn't warn when the deployment has no embedding provider", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      searchTransactions(async () => ({ rows: [] }));
      await searchKnowledgeEvidence(context, { businessId: "biz_1", query: "parking" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("records an operator's search as system, the actor the dashboard's role can act as", async () => {
    searchTransactions(async () => ({ rows: [] }));

    await searchKnowledgeEvidence(context, { userId: "user_1", businessId: "biz_1", query: "parking" });

    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, expect.objectContaining({ name: "knowledge.search_executed", actorType: "system" }));
  });

  it.each([
    ["picked", async () => [0]],
    ["none", async () => []],
    ["failed", async () => { throw new Error("rerank_http_500"); }],
  ] as const)("records a written conversation's rerank as %s, with the reranker and its duration", async (outcome, rerank) => {
    searchTransactions(async () => ({ rows: [] }));
    const entries = [{ id: "entry_parking", title: "Parking", content: "Park behind the building, on Rue Sainte-Catherine.", priority: 0 }];

    await searchAgentKnowledge({ ...context, reranker: { name: "responses:test", rerank } }, { businessId: "biz_1", query: "Où est le parking ?", entries, rerank: true });

    const { properties } = mocks.recordProductEvent.mock.calls[0]![1];
    expect(properties).toMatchObject({ reranker: "responses:test", rerankOutcome: outcome, rerankDurationMs: expect.any(Number) });
    expect(Number.isInteger(properties.rerankDurationMs)).toBe(true);
    expect(JSON.stringify(properties)).not.toContain("parking");
    expect(validateTelemetryEvent({ name: "knowledge.search_executed", businessId: "biz_1", deploymentMode: "cloud", properties })).toEqual({ ok: true, missing: [] });
  });

  it("records no rerank on a call's search", async () => {
    searchTransactions(async () => ({ rows: [] }));
    const rerank = vi.fn(async () => [0]);
    const entries = [{ id: "entry_parking", title: "Parking", content: "Park behind the building.", priority: 0 }];

    await searchAgentKnowledge({ ...context, reranker: { name: "responses:test", rerank } }, { businessId: "biz_1", query: "Where is the parking?", entries, callId: "call_1" });

    expect(rerank).not.toHaveBeenCalled();
    expect(mocks.recordProductEvent.mock.calls[0]![1].properties).not.toHaveProperty("rerankOutcome");
  });
});

describe("business snapshot telemetry", () => {
  it("records business.snapshot_refreshed after a successful refresh", async () => {
    mocks.withBusinessTransaction.mockResolvedValue("version_1");

    await expect(refreshBusinessSnapshot(context, { businessId: "biz_1" })).resolves.toBe("version_1");

    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, expect.objectContaining({
      name: "business.snapshot_refreshed",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
    }));
  });

  it("does not record business.snapshot_refreshed when the refresh fails", async () => {
    mocks.withBusinessTransaction.mockRejectedValue(new Error("refresh failed"));

    await expect(refreshBusinessSnapshot(context, { businessId: "biz_1" })).rejects.toThrow("refresh failed");

    expect(mocks.recordProductEvent).not.toHaveBeenCalled();
  });
});
