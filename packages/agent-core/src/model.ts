import { createHash } from "node:crypto";

import { createOpenAI, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { trimTrailingSlashes, type AiUsage } from "@lobbystack/shared";
import { defaultSettingsMiddleware, generateText, Output, wrapLanguageModel, type LanguageModel, type LanguageModelUsage } from "ai";
import type { z } from "zod";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-6-luna";
const DEFAULT_REASONING_EFFORT = "high";
// The efforts gpt-6-luna accepts.
const REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
const SERVICE_TIERS = ["auto", "default", "flex", "priority"] as const;
type ServiceTier = (typeof SERVICE_TIERS)[number];
// OpenAI bills priority processing (Fast mode) at twice the standard rates.
const PRIORITY_PRICE_MULTIPLIER = 2;

function serviceTier(environment: AgentModelEnvironment): ServiceTier | undefined {
  const value = environment.AI_CHAT_SERVICE_TIER?.trim();
  return (SERVICE_TIERS as readonly string[]).includes(value ?? "") ? value as ServiceTier : undefined;
}

type AgentModelEnvironment = Record<string, string | undefined>;

function usesOpenAI(environment: AgentModelEnvironment): boolean {
  return trimTrailingSlashes(environment.AI_CHAT_BASE_URL?.trim() || DEFAULT_BASE_URL) === DEFAULT_BASE_URL;
}

// Website chat and calls share one text model, set with the AI_CHAT_* variables.
export function agentModelId(environment: AgentModelEnvironment = process.env): { provider: string; model: string } {
  return {
    provider: environment.AI_CHAT_PROVIDER_NAME?.trim() || "openai",
    model: environment.AI_CHAT_MODEL?.trim() || DEFAULT_MODEL,
  };
}

function price(value: string | undefined): number | undefined {
  const parsed = value?.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

// Token usage in the shape AI generation events record. Costs use the AI_CHAT_*
// rates only when they are versioned; otherwise the cost stays unknown rather
// than wrong.
function costUsd(usage: AiUsage, rates: { input: number; cachedInput: number; output: number }): number {
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens ?? 0);
  const uncached = (usage.inputTokens ?? 0) - cached;
  return (uncached * rates.input + cached * rates.cachedInput + (usage.outputTokens ?? 0) * rates.output) / 1_000_000;
}

export function describeAgentUsage(raw: LanguageModelUsage | undefined, latencyMs: number, environment: AgentModelEnvironment = process.env): AiUsage {
  const { provider, model } = agentModelId(environment);
  const usage: AiUsage = {
    provider,
    model,
    latencyMs,
    ...(raw?.inputTokens !== undefined ? { inputTokens: raw.inputTokens } : {}),
    ...(raw?.outputTokens !== undefined ? { outputTokens: raw.outputTokens } : {}),
    ...(raw?.totalTokens !== undefined ? { totalTokens: raw.totalTokens } : {}),
    ...(raw?.inputTokenDetails?.cacheReadTokens !== undefined ? { cachedInputTokens: raw.inputTokenDetails.cacheReadTokens } : {}),
    ...(raw?.outputTokenDetails?.reasoningTokens !== undefined ? { reasoningTokens: raw.outputTokenDetails.reasoningTokens } : {}),
  };
  const input = price(environment.AI_CHAT_INPUT_COST_PER_MILLION_TOKENS);
  const output = price(environment.AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS);
  // Cached input is often a tenth of the input price. Without its own rate,
  // cached tokens cost the full input price.
  const cachedInput = price(environment.AI_CHAT_CACHED_INPUT_COST_PER_MILLION_TOKENS) ?? input;
  const version = environment.AI_CHAT_PRICING_VERSION?.trim();
  const source = environment.AI_CHAT_PRICING_SOURCE?.trim();
  const effective = environment.AI_CHAT_PRICING_EFFECTIVE_DATE?.trim();
  if (input === undefined || output === undefined || !version || !source || !effective) return usage;
  const multiplier = usesOpenAI(environment) && serviceTier(environment) === "priority" ? PRIORITY_PRICE_MULTIPLIER : 1;
  return {
    ...usage,
    totalCostUsd: costUsd(usage, { input, cachedInput: cachedInput!, output }) * multiplier,
    pricingVersion: version,
    pricingSource: source,
    pricingEffectiveDate: effective,
    ratesUsdPerMillionTokens: { input, cachedInput: cachedInput!, output },
  };
}

function reasoningEffort(environment: AgentModelEnvironment): ReasoningEffort {
  const value = environment.AI_CHAT_REASONING_EFFORT?.trim();
  return (REASONING_EFFORTS as readonly string[]).includes(value ?? "") ? value as ReasoningEffort : DEFAULT_REASONING_EFFORT;
}

/**
 * A written reply's cap on each model step's output, so no reply runs long
 * even when a visitor talks the model past its instructions, which keep the
 * visible reply to about 100 words.
 */
export const WEB_CHAT_MAX_OUTPUT_TOKENS = 4_000;

/**
 * The same cap when the model reasons. OpenAI counts reasoning tokens toward
 * max_output_tokens, and at high effort a step can reason for thousands of
 * tokens before it writes, so 4,000 left some replies cut mid-sentence.
 * OpenAI's reasoning guide suggests reserving at least 25,000 tokens for
 * reasoning and output. A step that would have fit 4,000 costs the same;
 * only a long one now gets to finish.
 */
export const REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS = 25_000;

/** Whether the chat model reasons: OpenAI's Responses API with any effort above none. */
function chatModelReasons(environment: AgentModelEnvironment): boolean {
  return usesOpenAI(environment) && reasoningEffort(environment) !== "none";
}

/** The cap on each model step's output in a written reply, for the chat model AI_CHAT_* sets. */
export function writtenReplyMaxOutputTokens(environment: AgentModelEnvironment = process.env): number {
  return chatModelReasons(environment) ? REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS : WEB_CHAT_MAX_OUTPUT_TOKENS;
}

const DEFAULT_TASK_REASONING_EFFORT: ReasoningEffort = "low";

// Call summaries and GPT-Live delegation run on the AI_CHAT_* endpoint and key
// with their own model (AI_SUMMARY_MODEL, AI_DELEGATION_MODEL) and reasoning
// effort, which defaults to low. The AI_CHAT_* prices describe the chat model,
// so they only price work that runs on that same model.
function taskEnvironment(
  environment: AgentModelEnvironment,
  prefix: "AI_SUMMARY" | "AI_DELEGATION",
  defaultServiceTier?: ServiceTier,
): AgentModelEnvironment {
  const chatModel = agentModelId(environment).model;
  const model = environment[`${prefix}_MODEL`]?.trim() || chatModel;
  const effort = environment[`${prefix}_REASONING_EFFORT`]?.trim();
  const task: AgentModelEnvironment = {
    ...environment,
    AI_CHAT_MODEL: model,
    AI_CHAT_REASONING_EFFORT: (REASONING_EFFORTS as readonly string[]).includes(effort ?? "") ? effort : DEFAULT_TASK_REASONING_EFFORT,
  };
  if (defaultServiceTier) {
    const tier = environment[`${prefix}_SERVICE_TIER`]?.trim();
    task.AI_CHAT_SERVICE_TIER = (SERVICE_TIERS as readonly string[]).includes(tier ?? "") ? tier : defaultServiceTier;
  }
  if (model !== chatModel) {
    delete task.AI_CHAT_INPUT_COST_PER_MILLION_TOKENS;
    delete task.AI_CHAT_CACHED_INPUT_COST_PER_MILLION_TOKENS;
    delete task.AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS;
  }
  return task;
}

export function callSummaryEnvironment(environment: AgentModelEnvironment = process.env): AgentModelEnvironment {
  return taskEnvironment(environment, "AI_SUMMARY");
}

// The agent behind a GPT-Live call answers while the caller waits in silence,
// and each step on high reasoning costs seconds. Website chat keeps AI_CHAT_*.
// OpenAI's GPT-Live guide suggests priority processing for latency-sensitive
// delegation. A delegation costs a fraction of a cent, so twice that is fine.
export function liveDelegationEnvironment(environment: AgentModelEnvironment = process.env): AgentModelEnvironment {
  return taskEnvironment(environment, "AI_DELEGATION", "priority");
}

/**
 * Whether the delegation model can return a call's answers as
 * LIVE_ANSWER_SCHEMA. OpenAI's Responses API enforces the schema. Other
 * OpenAI-compatible endpoints get only `{"type":"json_object"}` without it,
 * so every answer would fail validation; they answer in plain text instead.
 */
export function supportsStructuredLiveAnswers(environment: AgentModelEnvironment = process.env): boolean {
  return usesOpenAI(liveDelegationEnvironment(environment));
}

/**
 * Runs one structured-output call on the call-summary model (AI_SUMMARY_*)
 * and reports its usage. Business summaries, business hours and call
 * summaries share it.
 */
export async function generateSummaryObject<SCHEMA extends z.ZodType>(input: {
  model: LanguageModel;
  name: string;
  schema: SCHEMA;
  instructions: string;
  prompt: string;
  timeoutMs: number;
  abortSignal?: AbortSignal | undefined;
  environment?: AgentModelEnvironment | undefined;
}): Promise<{ output: z.infer<SCHEMA>; usage: AiUsage }> {
  const startedAt = performance.now();
  const result = await generateText({
    model: input.model,
    instructions: input.instructions,
    prompt: input.prompt,
    output: Output.object({ name: input.name, schema: input.schema }),
    maxRetries: 1,
    timeout: input.timeoutMs,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
  });
  const usage = describeAgentUsage(result.totalUsage, performance.now() - startedAt, callSummaryEnvironment(input.environment ?? process.env));
  return { output: result.output as z.infer<SCHEMA>, usage };
}

// The provider name createAgentModel's OpenAI model reports. Other
// OpenAI-compatible endpoints report "<name>.chat".
const OPENAI_RESPONSES_PROVIDER = "openai.responses";

/**
 * OpenAI's safety identifier for a business: a SHA-256 of its id, so OpenAI
 * can tell businesses apart without learning which one. 64 hex characters,
 * OpenAI's limit. Never derived from the caller or visitor.
 */
export function businessSafetyIdentifier(businessId: string): string {
  return createHash("sha256").update(`lobbystack-business:${businessId}`).digest("hex");
}

/**
 * The model, sending the business's safety identifier with every request
 * when it runs on OpenAI's Responses API. Any other model comes back as it is,
 * since other endpoints don't take the option.
 */
export function withSafetyIdentifier(model: LanguageModel, businessId: string): LanguageModel {
  if (typeof model === "string" || model.provider !== OPENAI_RESPONSES_PROVIDER) return model;
  const openai: OpenAILanguageModelResponsesOptions = { safetyIdentifier: businessSafetyIdentifier(businessId) };
  return wrapLanguageModel({ model, middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai } } }) });
}

/** The call-summary model and its id, or undefined when no text model is configured. */
export function createSummaryModel(environment: AgentModelEnvironment = process.env): { model: LanguageModel; modelId: { provider: string; model: string } } | undefined {
  const summary = callSummaryEnvironment(environment);
  const model = createAgentModel(summary);
  return model ? { model, modelId: agentModelId(summary) } : undefined;
}

/**
 * How long one request from a live call's model may wait for OpenAI's
 * response before it counts as a failed attempt the SDK retries. With one
 * retry and the SDK's 2-second backoff, a step that hangs twice gives up
 * after 26 seconds, inside the 30 seconds a delegation may take.
 */
export const LIVE_MODEL_ATTEMPT_TIMEOUT_MS = 12_000;

/**
 * fetch with a limit on each request. The SDK's own timeouts cover a step's
 * attempts together, so a hung first attempt would leave no time to retry.
 * A request past the limit fails as a network error, which the SDK retries;
 * an abort from the caller stays an abort.
 */
export function fetchWithAttemptTimeout(timeoutMs: number): typeof globalThis.fetch {
  return async (input, init) => {
    const attempt = AbortSignal.timeout(timeoutMs);
    try {
      return await globalThis.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, attempt]) : attempt });
    } catch (error) {
      if (attempt.aborted && !init?.signal?.aborted) throw new TypeError("fetch failed", { cause: new Error(`No response within ${timeoutMs} ms.`) });
      throw error;
    }
  };
}

// OpenAI itself gets the Responses API: its reasoning models only accept
// tools with reasoning turned on there. Any other OpenAI-compatible endpoint
// gets chat completions, which is all most of them speak. A live call's model
// passes attemptTimeoutMs; written replies keep the provider's own fetch.
export function createAgentModel(environment: AgentModelEnvironment = process.env, options: { attemptTimeoutMs?: number } = {}): LanguageModel | undefined {
  const baseURL = environment.AI_CHAT_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const apiKey = environment.AI_CHAT_API_KEY?.trim() || environment.OPENAI_API_KEY?.trim();
  if (!apiKey && baseURL === DEFAULT_BASE_URL) return undefined;
  const { provider: name, model } = agentModelId(environment);
  const transport = { ...(apiKey ? { apiKey } : {}), ...(options.attemptTimeoutMs ? { fetch: fetchWithAttemptTimeout(options.attemptTimeoutMs) } : {}) };
  if (usesOpenAI(environment)) {
    const tier = serviceTier(environment);
    const openai: OpenAILanguageModelResponsesOptions = { reasoningEffort: reasoningEffort(environment), store: false, ...(tier ? { serviceTier: tier } : {}) };
    return wrapLanguageModel({
      model: createOpenAI(transport).responses(model),
      middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai } } }),
    });
  }
  const provider = createOpenAICompatible({ name, baseURL, ...transport });
  return wrapLanguageModel({
    model: provider.chatModel(model),
    middleware: defaultSettingsMiddleware({ settings: { temperature: 0.2 } }),
  });
}
