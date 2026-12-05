import { trimTrailingSlashes } from "@lobbystack/shared";

/** One passage or entry a search found, as the reranker reads it. */
export type RerankCandidate = { title: string; text: string };

/**
 * Orders a search's candidates by how well each answers the question. Returns
 * the indexes of the ones that help, best first, at most `limit`; an empty
 * list means none does. Throws on any failure, so the caller keeps its own
 * order.
 */
export type KnowledgeReranker = {
  readonly name: string;
  rerank(input: { question: string; candidates: readonly RerankCandidate[]; limit: number; signal?: AbortSignal; onUsage?: (usage: RerankUsage) => void }): Promise<number[]>;
};

/** The tokens one rerank request used, as the provider reported them. */
export type RerankUsage = { inputTokens: number; outputTokens: number };

function usageOf(payload: Record<string, unknown>): RerankUsage {
  const usage = (payload.usage ?? {}) as Record<string, unknown>;
  const number = (value: unknown) => typeof value === "number" ? value : 0;
  return { inputTokens: number(usage.input_tokens ?? usage.prompt_tokens), outputTokens: number(usage.output_tokens ?? usage.completion_tokens) };
}

export type KnowledgeRerankerEnvironment = Record<string, string | undefined>;

const OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_RESPONSES_MODEL = "gpt-5.4-nano";
const DECISIONS_MODEL = "gpt-6-luna";
// How much of each candidate the reranker reads.
const CANDIDATE_CHARACTERS = 1200;
// A Decisions answer at or above this probability says the passage helps.
const DECISIONS_RELEVANT = 0.5;

const INSTRUCTIONS = "You pick the passages that answer a caller's question for a business's receptionist. Reply with the numbers of the passages that help answer it, best first, comma-separated, at most LIMIT. Reply none when no passage helps.";

function numbered(candidates: readonly RerankCandidate[]): string {
  return candidates.map((candidate, index) => `[${index}] ${candidate.title}\n${candidate.text.slice(0, CANDIDATE_CHARACTERS)}`).join("\n\n");
}

/**
 * The indexes a reply lists, in its order, once each and in range; a number
 * that names no candidate is skipped. "none" lists none. Any other reply,
 * such as a sentence, throws.
 */
export function parseRerankReply(reply: string, count: number, limit: number): number[] {
  const text = reply.trim();
  if (/^none\.?$/i.test(text)) return [];
  // Trimmed first, so no two parts of the pattern can match the same run of spaces.
  if (!/^[\d,\s[\]]*\.?$/.test(text)) throw new Error("rerank_unreadable");
  const order: number[] = [];
  for (const match of text.matchAll(/\d+/g)) {
    const index = Number(match[0]);
    if (index < count && !order.includes(index)) order.push(index);
    if (order.length === limit) break;
  }
  if (!order.length) throw new Error("rerank_unreadable");
  return order;
}

async function postJson(url: string, apiKey: string | undefined, body: object, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`rerank_http_${response.status}`);
  return await response.json() as Record<string, unknown>;
}

/** OpenAI's Responses API, which returns the passages' numbers as text. */
export function responsesReranker(config: { apiKey?: string; baseURL?: string; model?: string }): KnowledgeReranker {
  const url = `${trimTrailingSlashes(config.baseURL ?? OPENAI_BASE_URL)}/responses`;
  const model = config.model ?? DEFAULT_RESPONSES_MODEL;
  return {
    name: `responses:${model}`,
    async rerank({ question, candidates, limit, signal, onUsage }) {
      const payload = await postJson(url, config.apiKey, { model, store: false, reasoning: { effort: "low" }, instructions: INSTRUCTIONS.replace("LIMIT", String(limit)), input: `Question: ${question}\n\n${numbered(candidates)}` }, signal);
      onUsage?.(usageOf(payload));
      const text = typeof payload.output_text === "string" ? payload.output_text
        : ((payload.output as Array<{ content?: Array<{ type?: string; text?: string }> }> | undefined) ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("");
      return parseRerankReply(text, candidates.length, limit);
    },
  };
}

/** An OpenAI-compatible chat completions endpoint, for providers without the Responses API. */
export function chatCompletionsReranker(config: { apiKey?: string; baseURL: string; model: string }): KnowledgeReranker {
  const url = `${trimTrailingSlashes(config.baseURL)}/chat/completions`;
  return {
    name: `chat:${config.model}`,
    async rerank({ question, candidates, limit, signal, onUsage }) {
      const payload = await postJson(url, config.apiKey, { model: config.model, messages: [{ role: "system", content: INSTRUCTIONS.replace("LIMIT", String(limit)) }, { role: "user", content: `Question: ${question}\n\n${numbered(candidates)}` }] }, signal);
      onUsage?.(usageOf(payload));
      const choices = payload.choices as Array<{ message?: { content?: string } }> | undefined;
      return parseRerankReply(choices?.[0]?.message?.content ?? "", candidates.length, limit);
    },
  };
}

/**
 * OpenAI's Decisions API: one predicate per candidate, asking whether it
 * helps answer the question. Candidates rank by probability, and those below
 * DECISIONS_RELEVANT drop. Needs a key with the api.decisions.write permission.
 */
export function decisionsReranker(config: { apiKey?: string; baseURL?: string }): KnowledgeReranker {
  const url = `${trimTrailingSlashes(config.baseURL ?? OPENAI_BASE_URL)}/decisions`;
  return {
    name: `decisions:${DECISIONS_MODEL}`,
    async rerank({ question, candidates, limit, signal, onUsage }) {
      const payload = await postJson(url, config.apiKey, {
        model: DECISIONS_MODEL,
        input: `Question: ${question}\n\n${numbered(candidates)}`,
        questions: candidates.map((_, index) => ({ type: "predicate", name: `p${index}`, instructions: `Does passage [${index}] contain information that helps answer the question?` })),
      }, signal);
      onUsage?.(usageOf(payload));
      const answers = (payload.answers as Array<{ type?: string; name?: string; probability?: number }> | undefined) ?? [];
      if (!answers.length) throw new Error("rerank_unreadable");
      return answers
        .flatMap((answer) => answer.type === "predicate" && typeof answer.probability === "number" && /^p\d+$/.test(answer.name ?? "") ? [{ index: Number(answer.name!.slice(1)), probability: answer.probability }] : [])
        .filter((answer) => answer.index < candidates.length && answer.probability >= DECISIONS_RELEVANT)
        .sort((a, b) => b.probability - a.probability || a.index - b.index)
        .slice(0, limit)
        .map((answer) => answer.index);
    },
  };
}

/**
 * The reranker AI_RERANK_* configure, or none. On OpenAI it defaults to the
 * Responses API with AI_RERANK_MODEL (gpt-5.4-nano); AI_RERANK_PROVIDER
 * decisions switches to the Decisions API, and off turns reranking off.
 * Another OpenAI-compatible endpoint reranks only with an AI_RERANK_MODEL, over
 * chat completions. The key falls back to AI_CHAT_API_KEY, then OPENAI_API_KEY.
 */
export function createKnowledgeReranker(environment: KnowledgeRerankerEnvironment = process.env): KnowledgeReranker | undefined {
  const provider = environment.AI_RERANK_PROVIDER?.trim() || "responses";
  if (provider === "off") return undefined;
  const baseURL = trimTrailingSlashes(environment.AI_RERANK_BASE_URL?.trim() || environment.AI_CHAT_BASE_URL?.trim() || OPENAI_BASE_URL);
  const apiKey = environment.AI_RERANK_API_KEY?.trim() || environment.AI_CHAT_API_KEY?.trim() || environment.OPENAI_API_KEY?.trim();
  const model = environment.AI_RERANK_MODEL?.trim();
  const openAi = baseURL === OPENAI_BASE_URL;
  if (openAi && !apiKey) return undefined;
  if (!openAi) return model ? chatCompletionsReranker({ ...(apiKey ? { apiKey } : {}), baseURL, model }) : undefined;
  if (provider === "decisions") return decisionsReranker({ ...(apiKey ? { apiKey } : {}), baseURL });
  return responsesReranker({ ...(apiKey ? { apiKey } : {}), baseURL, ...(model ? { model } : {}) });
}
