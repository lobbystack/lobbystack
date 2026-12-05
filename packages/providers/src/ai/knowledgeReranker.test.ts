import { afterEach, describe, expect, it, vi } from "vitest";

import { createKnowledgeReranker, decisionsReranker, parseRerankReply, responsesReranker } from "./knowledgeReranker";

const candidates = [{ title: "Pricing", text: "Starter is $30 a month." }, { title: "Parking", text: "Park behind the building." }, { title: "Hours", text: "Open 9 to 5." }];

function respondWith(body: object, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("parseRerankReply", () => {
  it("reads the numbers in order, once each, in range and up to the limit", () => {
    expect(parseRerankReply("2, 0, 2, 9, 1", 3, 2)).toEqual([2, 0]);
  });

  it("reads none as no passage helping, and refuses a reply with no number", () => {
    expect(parseRerankReply("None", 3, 6)).toEqual([]);
    expect(() => parseRerankReply("I can't tell.", 3, 6)).toThrow("rerank_unreadable");
  });

  it("refuses a sentence around numbers, and a reply whose numbers name no candidate", () => {
    expect(() => parseRerankReply("Passage 2 helps most, then 0.", 3, 6)).toThrow("rerank_unreadable");
    expect(() => parseRerankReply("None of these, but 1 is close", 3, 6)).toThrow("rerank_unreadable");
    expect(() => parseRerankReply("7, 9", 3, 6)).toThrow("rerank_unreadable");
    expect(parseRerankReply("[2], [0].", 3, 6)).toEqual([2, 0]);
  });
});

describe("responsesReranker", () => {
  it("sends the question and numbered candidates, and reports the order and usage", async () => {
    const fetchMock = respondWith({ output_text: "1, 0", usage: { input_tokens: 120, output_tokens: 3 } });
    const onUsage = vi.fn();
    await expect(responsesReranker({ apiKey: "key" }).rerank({ question: "Where do I park?", candidates, limit: 6, onUsage })).resolves.toEqual([1, 0]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "gpt-5.4-nano", store: false, input: expect.stringContaining("[1] Parking\nPark behind the building.") });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 120, outputTokens: 3 });
    // Only the question and the candidates go out.
    expect(Object.keys(JSON.parse(String(init.body))).sort()).toEqual(["input", "instructions", "model", "reasoning", "store"]);
  });

  it("throws on an error status, so search keeps its own order", async () => {
    respondWith({ error: { message: "rate limited" } }, 429);
    await expect(responsesReranker({ apiKey: "key" }).rerank({ question: "q", candidates, limit: 6 })).rejects.toThrow("rerank_http_429");
  });
});

describe("decisionsReranker", () => {
  it("asks one predicate per candidate and keeps the likely ones, most likely first", async () => {
    const fetchMock = respondWith({ answers: [{ type: "predicate", name: "p0", probability: 0.2 }, { type: "predicate", name: "p1", probability: 0.9 }, { type: "predicate", name: "p2", probability: 0.6 }] });
    await expect(decisionsReranker({ apiKey: "key" }).rerank({ question: "Where do I park?", candidates, limit: 6 })).resolves.toEqual([1, 2]);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { model: string; questions: Array<{ type: string; name: string }> };
    expect(body.model).toBe("gpt-6-luna");
    expect(body.questions.map((question) => `${question.type}:${question.name}`)).toEqual(["predicate:p0", "predicate:p1", "predicate:p2"]);
  });

  it("says no candidate helps when none is likely", async () => {
    respondWith({ answers: [{ type: "predicate", name: "p0", probability: 0.1 }, { type: "refusal", name: "p1" }] });
    await expect(decisionsReranker({ apiKey: "key" }).rerank({ question: "q", candidates, limit: 6 })).resolves.toEqual([]);
  });
});

describe("createKnowledgeReranker", () => {
  it("reranks with the Responses API on OpenAI, the Decisions API when asked, and not at all when off or without a key", () => {
    expect(createKnowledgeReranker({ OPENAI_API_KEY: "key" })?.name).toBe("responses:gpt-5.4-nano");
    expect(createKnowledgeReranker({ OPENAI_API_KEY: "key", AI_RERANK_MODEL: "gpt-5.4-mini" })?.name).toBe("responses:gpt-5.4-mini");
    expect(createKnowledgeReranker({ OPENAI_API_KEY: "key", AI_RERANK_PROVIDER: "decisions" })?.name).toBe("decisions:gpt-6-luna");
    expect(createKnowledgeReranker({ OPENAI_API_KEY: "key", AI_RERANK_PROVIDER: "off" })).toBeUndefined();
    expect(createKnowledgeReranker({})).toBeUndefined();
  });

  it("reranks on another OpenAI-compatible endpoint only with a model named for it", () => {
    expect(createKnowledgeReranker({ AI_CHAT_BASE_URL: "http://localhost:11434/v1" })).toBeUndefined();
    expect(createKnowledgeReranker({ AI_CHAT_BASE_URL: "http://localhost:11434/v1", AI_RERANK_MODEL: "qwen3" })?.name).toBe("chat:qwen3");
  });
});
