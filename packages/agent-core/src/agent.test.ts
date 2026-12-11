import { demoSnapshot } from "@lobbystack/shared";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

const { takeMessageForStaff, searchAgentKnowledge, recordUnansweredQuestion } = vi.hoisted(() => ({ takeMessageForStaff: vi.fn(), searchAgentKnowledge: vi.fn(), recordUnansweredQuestion: vi.fn(async () => null) }));
vi.mock("@lobbystack/domain", async (importOriginal) => ({ ...await importOriginal<typeof import("@lobbystack/domain")>(), takeMessageForStaff, searchAgentKnowledge, recordUnansweredQuestion }));

import { createConversationAgent, LIVE_AGENT_MAX_RETRIES } from "./agent";
import { businessSafetyIdentifier, createAgentModel, REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS, WEB_CHAT_MAX_OUTPUT_TOKENS } from "./model";
import { captureProviderRequests } from "./providerRequests.testing";
import type { AgentChannel } from "./tools";

type LanguageModelV4CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];

async function firstCall(channel: AgentChannel): Promise<LanguageModelV4CallOptions> {
  const calls: LanguageModelV4CallOptions[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      calls.push(options);
      return {
        content: [{ type: "text", text: "We're open until 5." }],
        finishReason: { unified: "stop", raw: undefined },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } },
        warnings: [],
      };
    },
  });
  const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel } });
  await agent.generate({ prompt: "When do you close?" });
  return calls[0]!;
}

/** A model that calls one tool, then does what `next` says. */
function modelCalling(toolName: string, input: Record<string, unknown>, next: () => { content: Array<{ type: "text"; text: string }> }) {
  let step = 0;
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
  return new MockLanguageModelV4({
    doGenerate: async () => {
      step += 1;
      if (step === 1) return { content: [{ type: "tool-call" as const, toolCallId: "call_1", toolName, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls" as const, raw: undefined }, usage, warnings: [] };
      return { ...next(), finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] };
    },
  });
}

describe("onAction", () => {
  const context = { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "sms" as const, conversationId: "conversation" };

  it("fires for a tool that changed something, before a later step fails", async () => {
    takeMessageForStaff.mockResolvedValue({ ok: true });
    const onAction = vi.fn();
    const agent = createConversationAgent({ model: modelCalling("takeMessage", { message: "Call me back" }, () => { throw new Error("provider down"); }), context, onAction });
    await expect(agent.generate({ prompt: "Have someone call me." })).rejects.toThrow("provider down");
    expect(onAction).toHaveBeenCalledOnce();
  });

  it("fires for an empty last step too", async () => {
    takeMessageForStaff.mockResolvedValue({ ok: true });
    const onAction = vi.fn();
    const agent = createConversationAgent({ model: modelCalling("takeMessage", { message: "Call me back" }, () => ({ content: [] })), context, onAction });
    expect((await agent.generate({ prompt: "Have someone call me." })).text).toBe("");
    expect(onAction).toHaveBeenCalledOnce();
  });

  it("stays quiet for a lookup, and for a tool that refused", async () => {
    const onAction = vi.fn();
    const lookup = createConversationAgent({ model: modelCalling("getBusinessHours", {}, () => ({ content: [{ type: "text", text: "We open at 9." }] })), context, onAction });
    await lookup.generate({ prompt: "When do you open?" });
    takeMessageForStaff.mockResolvedValue({ ok: false, reason: "Ask for a callback number." });
    const refused = createConversationAgent({ model: modelCalling("takeMessage", { message: "Call me" }, () => ({ content: [{ type: "text", text: "What's your number?" }] })), context, onAction });
    await refused.generate({ prompt: "Have someone call me." });
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("createConversationAgent", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("caps each website chat step's output so a reply can't run long", async () => {
    vi.stubEnv("AI_CHAT_BASE_URL", "https://llm.example.test/v1");
    expect((await firstCall("web_chat")).maxOutputTokens).toBe(WEB_CHAT_MAX_OUTPUT_TOKENS);
  });

  // OpenAI counts reasoning toward the cap, so a high-reasoning step needs room to write after it thinks.
  it("gives a written reply room to reason when the chat model reasons, and still caps it", async () => {
    vi.stubEnv("AI_CHAT_BASE_URL", "");
    vi.stubEnv("AI_CHAT_REASONING_EFFORT", "high");
    for (const channel of ["web_chat", "instagram", "sms"] as const) expect((await firstCall(channel)).maxOutputTokens).toBe(REASONING_WEB_CHAT_MAX_OUTPUT_TOKENS);
    vi.stubEnv("AI_CHAT_REASONING_EFFORT", "none");
    expect((await firstCall("web_chat")).maxOutputTokens).toBe(WEB_CHAT_MAX_OUTPUT_TOKENS);
  });

  it("leaves calls uncapped", async () => {
    expect((await firstCall("voice")).maxOutputTokens).toBeUndefined();
    expect((await firstCall("web_voice")).maxOutputTokens).toBeUndefined();
  });
});

describe("unanswered questions in a website chat", () => {
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
  const call = (toolName: string, input: Record<string, unknown>) => ({ content: [{ type: "tool-call" as const, toolCallId: `call_${toolName}`, toolName, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls" as const, raw: undefined }, usage, warnings: [] });
  // Searches, saves the question, then tells the visitor.
  const chat = async (outcome: "found" | "empty") => {
    recordUnansweredQuestion.mockClear();
    searchAgentKnowledge.mockResolvedValueOnce({ outcome, matches: outcome === "found" ? [{ title: "Open source", text: "The source code is public." }] : [] });
    const steps = [call("searchKnowledge", { query: "license terms" }), call("saveUnansweredQuestion", { question: "Which license is it under?" }), { content: [{ type: "text" as const, text: "I don't have that information." }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] }];
    let step = 0;
    const model = new MockLanguageModelV4({ doGenerate: async () => steps[step++]! });
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    const { text } = await agent.generate({ prompt: "What license is it under?" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return text;
  };

  it("saves a question the passages found don't answer, and still writes the reply", async () => {
    await expect(chat("found")).resolves.toBe("I don't have that information.");
    expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Which license is it under?", channel: "web_chat", conversationId: "chat_1" });
  });

  // A model that plays `steps` in order and records what each call allowed.
  type Step = { content: Array<ReturnType<typeof call>["content"][number] | { type: "text"; text: string }>; finishReason?: ReturnType<typeof call>["finishReason"] };
  const scripted = (steps: Step[]) => {
    const calls: LanguageModelV4CallOptions[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        calls.push(options);
        const next = steps[calls.length - 1] ?? { content: [] };
        return { content: next.content, finishReason: next.finishReason ?? { unified: "stop" as const, raw: undefined }, usage, warnings: [] };
      },
    });
    return { model, calls };
  };
  const reply = { content: [{ type: "text" as const, text: "I don't have that information." }] };
  const lookups = [call("getBusinessHours", {}), call("getBusinessServices", {}), call("searchKnowledge", { query: "license terms" })];

  it.each(["web_chat", "sms", "instagram"] as const)("still writes the reply on %s after three lookups and a save", async (channel) => {
    searchAgentKnowledge.mockResolvedValue({ outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] });
    const { model, calls } = scripted([...lookups, call("saveUnansweredQuestion", { question: "Which license is it under?" }), reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel, conversationId: "chat_1" } });
    const result = await agent.generate({ prompt: "What license is it under?" });
    expect(result.text).toBe("I don't have that information.");
    // The fourth step could only save; the one after it could only write.
    expect(calls[3]!.tools?.map((entry) => entry.name)).toEqual(["saveUnansweredQuestion"]);
    expect(calls[4]!.toolChoice).toEqual({ type: "none" });
  });

  it("lets a written reply's last step only write when it can't save", async () => {
    const { model, calls } = scripted([...lookups, reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", testChat: true } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    expect(calls[3]!.toolChoice).toEqual({ type: "none" });
  });

  const saveAndReply = { ...call("saveUnansweredQuestion", { question: "Which license is it under?" }), content: [...reply.content, ...call("saveUnansweredQuestion", { question: "Which license is it under?" }).content] };

  it("stops when the model saves and replies in the same step", async () => {
    searchAgentKnowledge.mockResolvedValue({ outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] });
    const { model, calls } = scripted([call("searchKnowledge", { query: "license terms" }), saveAndReply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    expect(calls).toHaveLength(2);
  });

  // A chat on 2026-12-07 saved a question the Help Center answers, with no search.
  it("goes on after a save refused for want of a search, so the model searches and saves", async () => {
    recordUnansweredQuestion.mockClear();
    searchAgentKnowledge.mockResolvedValue({ outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] });
    const { model, calls } = scripted([saveAndReply, call("searchKnowledge", { query: "license terms" }), saveAndReply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    expect(calls).toHaveLength(3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
  });

  it("can still save on the last step after a refused save and a search whose passages don't answer", async () => {
    recordUnansweredQuestion.mockClear();
    searchAgentKnowledge.mockResolvedValue({ outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] });
    const save = call("saveUnansweredQuestion", { question: "Which license is it under?" });
    const { model, calls } = scripted([save, call("searchKnowledge", { query: "license terms" }), call("getBusinessHours", {}), call("getBusinessServices", {}), save, reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    expect(calls[4]!.tools?.map((entry) => entry.name)).toEqual(["saveUnansweredQuestion"]);
    expect(calls[5]!.toolChoice).toEqual({ type: "none" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
  });

  it("lets a written reply's last step only write when no search ran, since the save would be refused", async () => {
    const { model, calls } = scripted([call("getBusinessHours", {}), call("getBusinessServices", {}), call("getBusinessHours", {}), reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    expect(calls[3]!.toolChoice).toEqual({ type: "none" });
  });

  it("leaves a call's steps open to every tool", async () => {
    searchAgentKnowledge.mockResolvedValue({ outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] });
    const { model, calls } = scripted([...lookups, reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_voice" } });
    await agent.generate({ prompt: "What license is it under?" });
    expect(calls[3]!.toolChoice).toEqual({ type: "auto" });
    expect(calls[3]!.tools?.length).toBeGreaterThan(1);
  });

  it("saves the question once when the search found nothing, as before", async () => {
    await chat("empty");
    expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "license terms", channel: "web_chat", conversationId: "chat_1" });
  });

  // After an empty search, the agent searches once more in other words. Each
  // search, and a save after them, put the same question on the list.
  const searchFor = (query: string, id: string) => ({ ...call("searchKnowledge", { query }), content: [{ type: "tool-call" as const, toolCallId: id, toolName: "searchKnowledge", input: JSON.stringify({ query }) }] });
  it.each([
    ["found nothing either", { outcome: "empty", matches: [] }],
    ["found passages that don't answer", { outcome: "found", matches: [{ title: "Open source", text: "The source code is public." }] }],
  ])("saves one question when a search found nothing and the next %s", async (_case, second) => {
    recordUnansweredQuestion.mockClear();
    searchAgentKnowledge.mockResolvedValueOnce({ outcome: "empty", matches: [] }).mockResolvedValueOnce(second);
    const { model } = scripted([searchFor("license terms", "call_1"), searchFor("software license", "call_2"), call("saveUnansweredQuestion", { question: "Which license is it under?" }), reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    await expect(agent.generate({ prompt: "What license is it under?" })).resolves.toMatchObject({ text: "I don't have that information." });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "license terms" }));
  });

  it("saves a question again for the person's next message", async () => {
    recordUnansweredQuestion.mockClear();
    searchAgentKnowledge.mockResolvedValueOnce({ outcome: "empty", matches: [] }).mockResolvedValueOnce({ outcome: "empty", matches: [] });
    const { model } = scripted([searchFor("license terms", "call_1"), reply, searchFor("refund policy", "call_2"), reply]);
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_chat", conversationId: "chat_1" } });
    const first = await agent.generate({ prompt: "What license is it under?" });
    await agent.generate({ messages: [{ role: "user", content: "What license is it under?" }, ...first.response.messages, { role: "user", content: "Can I get a refund?" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).toHaveBeenCalledTimes(2);
  });
});

// On a call with structured answers, the answer carries the unanswered
// question, so the agent has no tool for it and the call saves it.
describe("unanswered questions on a call with structured answers", () => {
  const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("not called"); } });
  const call = { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "voice" as const, callId: "call_1", callControl: { hangup: async () => undefined } };

  it("takes the question in the answer and saves it for the business, instead of offering the tool", async () => {
    recordUnansweredQuestion.mockClear();
    const agent = createConversationAgent({ model, context: call, structuredLiveAnswers: true });
    expect(Object.keys(agent.tools)).not.toContain("saveUnansweredQuestion");
    agent.saveUnansweredQuestion!("Do you do allergy testing?");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Do you do allergy testing?", channel: "voice", callId: "call_1" });
  });

  it("keeps the tool without structured answers, and saves nothing on a prospect demo", () => {
    expect(Object.keys(createConversationAgent({ model, context: call }).tools)).toContain("saveUnansweredQuestion");
    expect(createConversationAgent({ model, context: call }).saveUnansweredQuestion).toBeUndefined();
    expect(createConversationAgent({ model, context: { ...call, intakeOnly: true }, structuredLiveAnswers: true }).saveUnansweredQuestion).toBeUndefined();
  });
});

describe("safety identifier", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(["web_chat", "sms", "voice"] as const)("goes to OpenAI with every %s request, hashed from the business", async (channel) => {
    const requests = captureProviderRequests();
    const agent = createConversationAgent({ model: createAgentModel({ OPENAI_API_KEY: "sk-test" })!, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel } });
    await agent.generate({ prompt: "When do you close?" });
    expect(requests.length).toBeGreaterThan(0);
    for (const { body } of requests) expect(body.safety_identifier).toBe(businessSafetyIdentifier(demoSnapshot.businessId));
    expect(JSON.stringify(requests)).not.toContain(demoSnapshot.businessId);
  });

  it("stays off another OpenAI-compatible endpoint", async () => {
    const requests = captureProviderRequests();
    const agent = createConversationAgent({ model: createAgentModel({ AI_CHAT_BASE_URL: "http://127.0.0.1:18090/v1", AI_CHAT_MODEL: "local-model" })!, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel: "voice" } });
    await agent.generate({ prompt: "When do you close?" });
    expect(requests.length).toBeGreaterThan(0);
    for (const { body } of requests) expect(body).not.toHaveProperty("safety_identifier");
  });
});

describe("retries", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** How many requests a model that's always overloaded gets before the agent gives up. */
  async function attempts(channel: AgentChannel): Promise<number> {
    vi.useFakeTimers();
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new APICallError({ message: "Overloaded", url: "https://api.openai.com/v1/responses", requestBodyValues: {}, statusCode: 503, isRetryable: true }); } });
    const agent = createConversationAgent({ model, context: { domain: { db: {} as never }, snapshot: demoSnapshot, channel } });
    const result = agent.generate({ prompt: "When do you close?" }).then(() => undefined, (error: unknown) => error);
    // Past every backoff the SDK could wait.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBeInstanceOf(Error);
    return model.doGenerateCalls.length;
  }

  it.each(["voice", "web_voice"] as const)("retries a failed request once on a %s call, where the caller waits in silence", async (channel) => {
    expect(LIVE_AGENT_MAX_RETRIES).toBe(1);
    expect(await attempts(channel)).toBe(2);
  });

  it("keeps the SDK's two retries for a written reply", async () => {
    expect(await attempts("sms")).toBe(3);
  });
});
