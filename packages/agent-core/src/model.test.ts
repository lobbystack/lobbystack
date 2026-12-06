import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentModelId, businessSafetyIdentifier, createAgentModel, describeAgentUsage, liveDelegationEnvironment, REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS, supportsStructuredLiveAnswers, WEB_CHAT_MAX_OUTPUT_TOKENS, withSafetyIdentifier, writtenReplyMaxOutputTokens } from "./model";
import { captureProviderRequests } from "./providerRequests.testing";

describe("createAgentModel", () => {
  it("defaults to gpt-6-luna on OpenAI's Responses API", () => {
    const model = createAgentModel({ OPENAI_API_KEY: "sk-test" });
    expect(agentModelId({}).model).toBe("gpt-6-luna");
    expect(model).toMatchObject({ provider: "openai.responses", modelId: "gpt-6-luna" });
  });

  it("uses chat completions for other OpenAI-compatible endpoints", () => {
    const model = createAgentModel({ AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1", AI_CHAT_MODEL: "local-model" });
    expect(model).toMatchObject({ provider: "openai.chat", modelId: "local-model" });
  });

  it("treats OpenAI's URL with trailing slashes as OpenAI", () => {
    expect(createAgentModel({ OPENAI_API_KEY: "sk-test", AI_CHAT_BASE_URL: "https://api.openai.com/v1//" })).toMatchObject({ provider: "openai.responses" });
  });

  it("needs a key to reach OpenAI", () => {
    expect(createAgentModel({})).toBeUndefined();
  });
});

// An OpenAI-compatible endpoint gets response_format json_object without the
// schema, so a structured answer would fail on every call.
describe("writtenReplyMaxOutputTokens", () => {
  it("leaves room for reasoning on OpenAI, where reasoning counts toward the cap", () => {
    expect(writtenReplyMaxOutputTokens({})).toBe(REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS);
    expect(writtenReplyMaxOutputTokens({ AI_CHAT_REASONING_EFFORT: "low" })).toBe(REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS);
  });

  it("keeps the visible reply's cap when the model doesn't reason", () => {
    expect(writtenReplyMaxOutputTokens({ AI_CHAT_REASONING_EFFORT: "none" })).toBe(WEB_CHAT_MAX_OUTPUT_TOKENS);
    expect(writtenReplyMaxOutputTokens({ AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1" })).toBe(WEB_CHAT_MAX_OUTPUT_TOKENS);
  });
});

describe("supportsStructuredLiveAnswers", () => {
  it("is on for OpenAI's Responses API", () => {
    expect(supportsStructuredLiveAnswers({ OPENAI_API_KEY: "sk-test" })).toBe(true);
    expect(supportsStructuredLiveAnswers({ OPENAI_API_KEY: "sk-test", AI_CHAT_BASE_URL: "https://api.openai.com/v1/", AI_DELEGATION_MODEL: "gpt-6-mini" })).toBe(true);
  });

  it("is off for other OpenAI-compatible endpoints", () => {
    const environment = { AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1", AI_CHAT_MODEL: "local-model" };
    expect(createAgentModel(liveDelegationEnvironment(environment))).toMatchObject({ provider: "openai.chat" });
    expect(supportsStructuredLiveAnswers(environment)).toBe(false);
  });
});

describe("liveDelegationEnvironment", () => {
  it("runs live delegation on the chat model with low reasoning by default", () => {
    const environment = liveDelegationEnvironment({ OPENAI_API_KEY: "sk-test", AI_CHAT_REASONING_EFFORT: "high", AI_CHAT_INPUT_COST_PER_MILLION_TOKENS: "1", AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS: "2" });
    expect(environment).toMatchObject({ AI_CHAT_MODEL: "gpt-6-luna", AI_CHAT_REASONING_EFFORT: "low", AI_CHAT_INPUT_COST_PER_MILLION_TOKENS: "1" });
    expect(createAgentModel(environment)).toMatchObject({ provider: "openai.responses", modelId: "gpt-6-luna" });
  });

  it("takes its own model and reasoning effort, and drops the chat model's prices for another model", () => {
    const environment = liveDelegationEnvironment({ AI_CHAT_MODEL: "gpt-6-luna", AI_DELEGATION_MODEL: "gpt-6-mini", AI_DELEGATION_REASONING_EFFORT: "medium", AI_CHAT_INPUT_COST_PER_MILLION_TOKENS: "1", AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS: "2" });
    expect(environment).toMatchObject({ AI_CHAT_MODEL: "gpt-6-mini", AI_CHAT_REASONING_EFFORT: "medium" });
    expect(environment.AI_CHAT_INPUT_COST_PER_MILLION_TOKENS).toBeUndefined();
    expect(environment.AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS).toBeUndefined();
  });

  it("ignores an unknown reasoning effort", () => {
    expect(liveDelegationEnvironment({ AI_DELEGATION_REASONING_EFFORT: "fast" }).AI_CHAT_REASONING_EFFORT).toBe("low");
  });
});

describe("describeAgentUsage", () => {
  const priced = {
    AI_CHAT_INPUT_COST_PER_MILLION_TOKENS: "0.1",
    AI_CHAT_CACHED_INPUT_COST_PER_MILLION_TOKENS: "0.01",
    AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS: "0.5",
    AI_CHAT_PRICING_VERSION: "gpt-6-luna-2026-10",
    AI_CHAT_PRICING_SOURCE: "https://developers.openai.com/api/docs/models/gpt-6-luna",
    AI_CHAT_PRICING_EFFECTIVE_DATE: "2026-10-03",
  };
  const usage = { inputTokens: 2_800, outputTokens: 180, totalTokens: 2_980, inputTokenDetails: { cacheReadTokens: 2_600, noCacheTokens: 200, cacheWriteTokens: undefined }, outputTokenDetails: { reasoningTokens: 100, textTokens: 80 } };

  it("charges cached input at its own rate", () => {
    const described = describeAgentUsage(usage, 900, priced);
    // 200 uncached at $0.10, 2,600 cached at $0.01 and 180 output at $0.50 per million.
    expect(described.totalCostUsd).toBeCloseTo((200 * 0.1 + 2_600 * 0.01 + 180 * 0.5) / 1_000_000, 12);
    expect(described.ratesUsdPerMillionTokens).toEqual({ input: 0.1, cachedInput: 0.01, output: 0.5 });
  });

  it("charges cached input at the input rate when no cached rate is set", () => {
    const { AI_CHAT_CACHED_INPUT_COST_PER_MILLION_TOKENS: _cached, ...withoutCached } = priced;
    expect(describeAgentUsage(usage, 900, withoutCached).totalCostUsd).toBeCloseTo((2_800 * 0.1 + 180 * 0.5) / 1_000_000, 12);
  });

  it("leaves the cost unknown without all three pricing metadata fields", () => {
    const { AI_CHAT_PRICING_VERSION: _version, ...unversioned } = priced;
    expect(describeAgentUsage(usage, 900, unversioned)).not.toHaveProperty("totalCostUsd");
  });
});

describe("delegation service tier", () => {
  it("runs delegation on OpenAI's priority tier unless told otherwise", () => {
    expect(liveDelegationEnvironment({}).AI_CHAT_SERVICE_TIER).toBe("priority");
    expect(liveDelegationEnvironment({ AI_DELEGATION_SERVICE_TIER: "default" }).AI_CHAT_SERVICE_TIER).toBe("default");
    expect(liveDelegationEnvironment({ AI_DELEGATION_SERVICE_TIER: "turbo" }).AI_CHAT_SERVICE_TIER).toBe("priority");
  });

  it("prices priority processing at twice the standard rates", () => {
    const priced = { AI_CHAT_INPUT_COST_PER_MILLION_TOKENS: "0.1", AI_CHAT_OUTPUT_COST_PER_MILLION_TOKENS: "0.5", AI_CHAT_PRICING_VERSION: "v", AI_CHAT_PRICING_SOURCE: "s", AI_CHAT_PRICING_EFFECTIVE_DATE: "2026-10-03" };
    const usage = { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100, inputTokenDetails: { cacheReadTokens: 0, noCacheTokens: 1_000, cacheWriteTokens: undefined }, outputTokenDetails: { reasoningTokens: 0, textTokens: 100 } };
    const standard = describeAgentUsage(usage, 500, priced).totalCostUsd!;
    expect(describeAgentUsage(usage, 500, { ...priced, AI_CHAT_SERVICE_TIER: "priority" }).totalCostUsd).toBeCloseTo(standard * 2, 12);
  });
});

describe("withSafetyIdentifier", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const businessId = "6f1c2d3e-4a5b-4c6d-8e7f-901234567890";

  it("hashes the business ID into a stable value OpenAI accepts, without the ID itself", () => {
    const identifier = businessSafetyIdentifier(businessId);
    expect(identifier).toMatch(/^[0-9a-f]{64}$/);
    expect(identifier).toBe(businessSafetyIdentifier(businessId));
    expect(identifier).not.toBe(businessSafetyIdentifier("0a1b2c3d-4e5f-4a6b-8c7d-901234567890"));
    expect(identifier).not.toContain(businessId.replaceAll("-", "").slice(0, 8));
  });

  it("sends safety_identifier on OpenAI's Responses API", async () => {
    const requests = captureProviderRequests();
    await generateText({ model: withSafetyIdentifier(createAgentModel({ OPENAI_API_KEY: "sk-test" })!, businessId), prompt: "Hi" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toMatch(/\/responses$/);
    // The defaults createAgentModel sets still go out beside it.
    expect(requests[0]!.body).toMatchObject({ safety_identifier: businessSafetyIdentifier(businessId), store: false });
    expect(JSON.stringify(requests[0]!.body)).not.toContain(businessId);
  });

  it("sends nothing new to another OpenAI-compatible endpoint", async () => {
    const requests = captureProviderRequests();
    const model = createAgentModel({ AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1", AI_CHAT_MODEL: "local-model" })!;
    expect(withSafetyIdentifier(model, businessId)).toBe(model);
    await generateText({ model: withSafetyIdentifier(model, businessId), prompt: "Hi" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toMatch(/\/chat\/completions$/);
    expect(requests[0]!.body).not.toHaveProperty("safety_identifier");
    expect(JSON.stringify(requests[0]!.body)).not.toContain(businessSafetyIdentifier(businessId));
  });
});

describe("attempt timeout", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /** fetch that answers only when its request is aborted. */
  function hangingFetch() {
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("cuts a request with no response and lets the SDK retry it", async () => {
    const fetch = hangingFetch();
    const model = createAgentModel({ OPENAI_API_KEY: "sk-test" }, { attemptTimeoutMs: 50 })!;
    await expect(generateText({ model, prompt: "Hi", maxRetries: 1 })).rejects.toThrow(/No response within 50 ms/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("leaves the caller's own abort an abort, without a retry", async () => {
    const fetch = hangingFetch();
    const model = createAgentModel({ AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1", AI_CHAT_MODEL: "local-model" }, { attemptTimeoutMs: 60_000 })!;
    const abort = new AbortController();
    const result = generateText({ model, prompt: "Hi", maxRetries: 1, abortSignal: abort.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("isn't added to a model created without it, as written replies are", async () => {
    const requests = captureProviderRequests();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await generateText({ model: createAgentModel({ OPENAI_API_KEY: "sk-test" })!, prompt: "Hi" });
    expect(requests).toHaveLength(1);
    expect(timeout).not.toHaveBeenCalled();
    timeout.mockRestore();
  });
});
