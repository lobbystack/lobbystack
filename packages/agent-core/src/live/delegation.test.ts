import { EventEmitter } from "node:events";

import { demoSnapshot, type BusinessContextSnapshot } from "@lobbystack/shared";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Runs delegations through the real agent and tools, with a
// scripted model in place of OpenAI and the domain writes stubbed.

const sockets = vi.hoisted(() => [] as Array<EventEmitter & { sent: unknown[] }>);
const domain = vi.hoisted(() => ({
  takeMessageForStaff: vi.fn(async (..._args: unknown[]) => ({ ok: true, inboxItemId: "inbox_1" })),
  searchKnowledgeEvidence: vi.fn(async (..._args: unknown[]) => ({ outcome: "found", matches: [{ title: "Payment", content: "We accept debit and credit cards." }] })),
  recordUnansweredQuestion: vi.fn(async (..._args: unknown[]) => null),
  recordTextConsentForCaller: vi.fn(async (..._args: unknown[]) => "declined"),
}));

vi.mock("openai/resources/live/sideband/ws", () => ({
  SidebandWS: class extends EventEmitter {
    sent: unknown[] = [];
    constructor() {
      super();
      sockets.push(this as never);
    }
    socket = new EventEmitter();
    send(event: unknown) { this.sent.push(event); }
    close() { /* the fake has no connection */ }
  },
}));
vi.mock("@lobbystack/domain", async () => ({
  countKnowledgeTokens: (await import("../../../domain/src/knowledgeRanking")).countKnowledgeTokens,
  KNOWLEDGE_SEARCH_TOKEN_BUDGET: 3000,
  searchKnowledgeEvidence: domain.searchKnowledgeEvidence,
  searchAgentKnowledge: (await import("../knowledgeLookup.testing")).knowledgeLookupWith(domain.searchKnowledgeEvidence),
  takeMessageForStaff: domain.takeMessageForStaff,
  recordUnansweredQuestion: domain.recordUnansweredQuestion,
  recordTextConsentForCaller: domain.recordTextConsentForCaller,
}));

import { createConversationAgent } from "../agent";
import { LiveCallController, type DelegationTiming } from "./callController";
import { MESSAGE_ALREADY_OFFERED } from "./messageOffer";

type LanguageModelV4CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];
type LanguageModelV4GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const snapshot: BusinessContextSnapshot = {
  ...demoSnapshot,
  services: [
    { id: "svc-checkup", name: "General Checkup", durationMinutes: 30, description: "A routine visit with a family doctor." },
    { id: "svc-vaccine", name: "Vaccination Visit", durationMinutes: 15 },
  ],
};

const usage = {
  inputTokens: { total: 1_300, noCache: 10, cacheRead: 1_290, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};

function toolCall(toolName: string, input: Record<string, unknown> = {}): LanguageModelV4GenerateResult {
  return { content: [{ type: "tool-call", toolCallId: `call_${toolName}`, toolName, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls", raw: undefined }, usage, warnings: [] };
}

function reply(text: string): LanguageModelV4GenerateResult {
  return { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
}

// Answers each model call with the next scripted step.
function scriptedModel(steps: LanguageModelV4GenerateResult[]) {
  const calls: LanguageModelV4CallOptions[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      calls.push(options);
      const step = steps[calls.length - 1];
      if (!step) throw new Error("The model was called more times than scripted.");
      return step;
    },
  });
  return { model, calls };
}

async function delegate(steps: LanguageModelV4GenerateResult[], caller: string, options: { directToolAnswers?: boolean; structuredLiveAnswers?: boolean; hangup?: () => Promise<void>; transfer?: (destination: string) => Promise<boolean>; snapshot?: BusinessContextSnapshot; language?: string; browser?: boolean } = {}) {
  const { model, calls } = scriptedModel(steps);
  const callControl = { hangup: options.hangup ?? vi.fn(async () => undefined), ...(options.transfer ? { transfer: options.transfer } : {}) };
  const business = options.snapshot ?? snapshot;
  const agent = createConversationAgent({
    model,
    context: options.browser
      ? { domain: { db: {} as never }, snapshot: business, channel: "web_voice", callId: "call_web", conversationId: "conversation_web", callControl }
      : { domain: { db: {} as never }, snapshot: business, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl },
    directToolAnswers: options.directToolAnswers ?? true,
    ...(options.structuredLiveAnswers ? { structuredLiveAnswers: true } : {}),
  });
  const timings: DelegationTiming[] = [];
  new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent, ...(options.language ? { language: options.language } : {}) }, onDelegation: (timing) => timings.push(timing) }).start();
  const socket = sockets.at(-1)!;
  socket.emit("session.input_transcript.delta", { delta: caller, start_ms: 0, end_ms: 1_000 });
  socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 900 });
  await vi.waitFor(() => expect(timings).toHaveLength(1));
  const commentary = socket.sent.find((event) => (event as { type?: string }).type === "session.commentary.append") as { content: string; delegation_id: string };
  return { timing: timings[0]!, commentary, calls, sent: socket.sent as Array<{ type?: string }> };
}

beforeEach(() => {
  sockets.length = 0;
  domain.takeMessageForStaff.mockClear();
  domain.recordUnansweredQuestion.mockClear();
  domain.recordTextConsentForCaller.mockClear();
});

describe("live delegation", () => {
  // The next step comes in its own field, so the controller can drop a repeated message offer.
  it("asks the model for the structured answer and speaks its answer and next step", async () => {
    const fields = { answer: "The clinic doesn't list allergy testing.", nextStep: "Would you like me to take a message for the team?", nextStepOffersMessage: true, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false };
    const { timing, commentary, calls } = await delegate([reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

    expect(calls[0]!.responseFormat).toMatchObject({ type: "json", name: "live_answer" });
    expect(commentary.content).toBe("The clinic doesn't list allergy testing. Would you like me to take a message for the team?");
    expect(timing).toMatchObject({ failed: false, directAnswer: false });
  });

  // With the guard on, every answer after the offer is checked for a repeat.
  // The questions that collect the message must still reach the caller, and
  // takeMessage must save it.
  it("takes a message the caller accepted after the offer, with the guard on", async () => {
    const answer = (fields: Record<string, unknown>) => reply(JSON.stringify({ answer: "", nextStep: "", nextStepOffersMessage: false, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false, ...fields }));
    const { model } = scriptedModel([
      answer({ answer: "The clinic doesn't list allergy testing.", nextStep: "Would you like me to take a message for the team?", nextStepOffersMessage: true }),
      answer({ nextStep: "What should the message say?", nextStepOffersMessage: true, callerAskedForTeam: true, callerLeavingMessage: true }),
      answer({ answer: "Got it.", nextStep: "And what name should the team ask for?", nextStepOffersMessage: true, callerLeavingMessage: true }),
      toolCall("takeMessage", { message: "Asks whether the clinic does allergy testing.", callerName: "Sam" }),
      answer({ answer: "The clinic doesn't list insurers.", nextStep: "Want me to pass that on too?", nextStepOffersMessage: true }),
    ]);
    const agent = createConversationAgent({
      model,
      context: { domain: { db: {} as never }, snapshot, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } },
      directToolAnswers: true,
      structuredLiveAnswers: true,
    });
    const timings: DelegationTiming[] = [];
    new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
    const socket = sockets.at(-1)!;
    const turns = ["Do you do allergy testing?", "Yes, please take a message.", "Ask them if they do allergy tests.", "I'm Sam.", "Do you take Blue Cross?"];
    for (const [index, caller] of turns.entries()) {
      socket.emit("session.input_transcript.delta", { delta: ` ${caller}`, start_ms: index * 4_000, end_ms: index * 4_000 + 1_000 });
      socket.emit("session.delegation.created", { delegation: { id: `item_${index + 1}` }, offset_ms: index * 4_000 + 900 });
      await vi.waitFor(() => expect(timings).toHaveLength(index + 1));
    }

    expect(timings.map((timing) => timing.answer)).toEqual([
      "The clinic doesn't list allergy testing. Would you like me to take a message for the team?",
      "What should the message say?",
      "Got it. And what name should the team ask for?",
      `The message is saved for the team: "Asks whether the clinic does allergy testing". The team will follow up. ${MESSAGE_ALREADY_OFFERED}`,
      `The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`,
    ]);
    expect(domain.takeMessageForStaff).toHaveBeenCalledTimes(1);
    expect(domain.takeMessageForStaff).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: "Asks whether the clinic does allergy testing.", callbackPhone: "+14165550134" }));
  });

  // An OpenAI-compatible endpoint can't enforce the schema, so its agent
  // answers in plain text. A saved message still counts as the offer.
  it("takes a message without structured answers and doesn't offer another", async () => {
    const { model, calls } = scriptedModel([
      toolCall("takeMessage", { message: "Asks whether the clinic does allergy testing.", callerName: "Sam" }),
      reply("The clinic doesn't list insurers."),
    ]);
    const agent = createConversationAgent({
      model,
      context: { domain: { db: {} as never }, snapshot, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } },
      directToolAnswers: true,
    });
    const timings: DelegationTiming[] = [];
    new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
    const socket = sockets.at(-1)!;
    for (const [index, caller] of ["Please tell the team I'm asking about allergy testing. I'm Sam.", "Do you take Blue Cross?"].entries()) {
      socket.emit("session.input_transcript.delta", { delta: ` ${caller}`, start_ms: index * 4_000, end_ms: index * 4_000 + 1_000 });
      socket.emit("session.delegation.created", { delegation: { id: `item_${index + 1}` }, offset_ms: index * 4_000 + 900 });
      await vi.waitFor(() => expect(timings).toHaveLength(index + 1));
    }

    expect(calls.map((call) => call.responseFormat)).toEqual([undefined, undefined]);
    expect(domain.takeMessageForStaff).toHaveBeenCalledTimes(1);
    expect(timings[1]).toMatchObject({ failed: false, answer: `The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}` });
  });

  // GPT-Live hears the note with the answer that saved the message, so it
  // doesn't offer another one right after.
  describe("the answer from a request that saved a message", () => {
    const message = toolCall("takeMessage", { message: "Asks whether the clinic does allergy testing.", callerName: "Sam" });

    it("carries the note when the reply is plain text", async () => {
      const { timing, commentary } = await delegate([message, reply("Your message is saved, Sam.")], "Please tell the team I'm asking about allergy testing. I'm Sam.", { directToolAnswers: false });

      expect(commentary.content).toBe(`Your message is saved, Sam. ${MESSAGE_ALREADY_OFFERED}`);
      expect(timing).toMatchObject({ failed: false });
    });

    it("carries the note when the request fails after the save", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { timing, commentary } = await delegate([message], "Please tell the team I'm asking about allergy testing. I'm Sam.", { directToolAnswers: false });
      error.mockRestore();

      expect(domain.takeMessageForStaff).toHaveBeenCalledTimes(1);
      expect(commentary.content).toBe(`The backend couldn't complete this request. ${MESSAGE_ALREADY_OFFERED}`);
      expect(timing).toMatchObject({ failed: true });
    });
  });

  // On a call with structured answers, the question the answer says the
  // business's information doesn't answer comes in the answer, decided with
  // the answer in view, and the call saves it.
  describe("an unanswered question in a structured answer", () => {
    const fields = { answer: "The clinic doesn't list allergy testing.", nextStep: "Would you like me to take a message for the team?", nextStepOffersMessage: true, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false, unansweredQuestion: "Do you do allergy testing?" };

    it("saves it after a search found passages, and speaks the answer, with no save tool call", async () => {
      const { timing, commentary, calls } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call.tools?.map((tool) => tool.name)).not.toContain("saveUnansweredQuestion");
      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: snapshot.businessId, question: "Do you do allergy testing?", channel: "voice", callId: "call_1" });
      expect(commentary.content).toBe("The clinic doesn't list allergy testing. Would you like me to take a message for the team?");
      expect(timing).toMatchObject({ tools: ["searchKnowledge"], modelSteps: 2, directAnswer: false, failed: false, unansweredQuestion: "saved" });
    });

    // On a German web call on 2026-12-06, the answer said the business's
    // information didn't cover Teams forwarding without searching, and the
    // question reached the list, though the Help Center answers it.
    it("saves nothing when no search ran in the request, and still speaks the answer", async () => {
      const { timing, commentary } = await delegate([reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      expect(commentary.content).toBe("The clinic doesn't list allergy testing. Would you like me to take a message for the team?");
      expect(timing).toMatchObject({ tools: [], modelSteps: 1, failed: false, unansweredQuestion: "dropped_no_search" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(domain.recordUnansweredQuestion).not.toHaveBeenCalled();
    });

    // In the self-provider eval, "Do you use VoxForge?" searched, found
    // nothing, and the answer named the model from the profile. The empty
    // search used to save the question anyway.
    it("saves nothing for an answer that has it, even after a search that found nothing", async () => {
      const answered = reply(JSON.stringify({ ...fields, answer: "No, the clinic uses GPT-Live.", unansweredQuestion: "" }));
      const { timing: profileOnly } = await delegate([answered], "Do you use VoxForge?", { structuredLiveAnswers: true });
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
      const { timing: afterEmpty } = await delegate([toolCall("searchKnowledge", { query: "Do you use VoxForge?" }), answered], "Do you use VoxForge?", { structuredLiveAnswers: true });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(domain.recordUnansweredQuestion).not.toHaveBeenCalled();
      expect([profileOnly.unansweredQuestion, afterEmpty.unansweredQuestion]).toEqual(["none", "none"]);
    });

    it("saves the answer's question after a search that found nothing, and nothing after one that failed", async () => {
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
      const { timing: afterEmpty } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "unavailable", matches: [] });
      const { timing: afterFailure } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "Do you do allergy testing?" }));
      expect([afterEmpty.unansweredQuestion, afterFailure.unansweredQuestion]).toEqual(["saved", "dropped_search_unavailable"]);
    });

    // The empty search is the evidence; a second search that failed takes nothing away from it.
    it("saves the answer's question when a search found nothing and the next one failed", async () => {
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] }).mockResolvedValueOnce({ outcome: "unavailable", matches: [] });
      const { timing } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), toolCall("searchKnowledge", { query: "allergy panel" }), reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "Do you do allergy testing?" }));
      expect(timing.unansweredQuestion).toBe("saved");
    });

    // Without a structured answer, nothing judged the empty search, so its
    // query is the gap, as it was before answers named it.
    describe("when no structured answer comes back", () => {
      const callContext = { domain: { db: {} as never }, snapshot, channel: "voice" as const, callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } };

      it("saves an empty search's query when the request ends on a saved message", async () => {
        domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
        const { timing } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), toolCall("takeMessage", { message: "Asks whether the clinic does allergy testing.", callerName: "Sam" })], "Do you do allergy testing? If not, have someone call me back. I'm Sam.", { structuredLiveAnswers: true });

        expect(domain.takeMessageForStaff).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
        expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "allergy testing" }));
        expect(timing).toMatchObject({ directAnswer: true, unansweredQuestion: "saved" });
      });

      it("saves an empty search's query when the request fails after it, and nothing after a search that found passages", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
        const { timing: afterEmpty } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" })], "Do you do allergy testing?", { structuredLiveAnswers: true });
        const { timing: afterFound } = await delegate([toolCall("searchKnowledge", { query: "payment methods" })], "Do you take debit?", { structuredLiveAnswers: true });
        error.mockRestore();

        await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1);
        expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "allergy testing" }));
        expect([afterEmpty, afterFound]).toMatchObject([{ failed: true, unansweredQuestion: "saved" }, { failed: true, unansweredQuestion: "none" }]);
      });

      it("saves an empty search's query when the caller hangs up before the answer", async () => {
        domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
        let modelCalls = 0;
        const model = new MockLanguageModelV4({
          doGenerate: async (options) => {
            modelCalls += 1;
            if (modelCalls === 1) return toolCall("searchKnowledge", { query: "allergy testing" });
            return await new Promise<never>((_resolve, reject) => options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted"))));
          },
        });
        const agent = createConversationAgent({ model, context: callContext, directToolAnswers: true, structuredLiveAnswers: true });
        const timings: DelegationTiming[] = [];
        new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
        const socket = sockets.at(-1)!;
        socket.emit("session.input_transcript.delta", { delta: "Do you do allergy testing?", start_ms: 0, end_ms: 1_000 });
        socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 900 });
        await vi.waitFor(() => expect(modelCalls).toBe(2));
        socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 5 } });

        await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
        expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "allergy testing", callId: "call_1" }));
        expect(timings).toHaveLength(0);
      });
    });

    // After an empty search, the agent searches once more in other words.
    // Only the answer's question goes on the list.
    const search = (query: string, id: string): LanguageModelV4GenerateResult => ({ ...toolCall("searchKnowledge", { query }), content: [{ type: "tool-call", toolCallId: id, toolName: "searchKnowledge", input: JSON.stringify({ query }) }] });
    it.each([
      ["found nothing either", { outcome: "empty", matches: [] }],
      ["found passages that don't answer", { outcome: "found", matches: [{ title: "Services", content: "Checkups and vaccinations." }] }],
    ])("saves one question when a search found nothing and the next %s", async (_case, second) => {
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] }).mockResolvedValueOnce(second as never);
      await delegate([search("allergy testing", "call_1"), search("allergy panel", "call_2"), reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1);
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ question: "Do you do allergy testing?" }));
    });

    it("saves one question when two searches in the same step found nothing", async () => {
      domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] }).mockResolvedValueOnce({ outcome: "empty", matches: [] });
      const both = { ...search("allergy testing", "call_1"), content: [...search("allergy testing", "call_1").content, ...search("allergy panel", "call_2").content] };
      await delegate([both, reply(JSON.stringify(fields))], "Do you do allergy testing?", { structuredLiveAnswers: true });

      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1);
    });

    // On a web call on 2026-12-07, a caller asked for a comparison twice, 50
    // seconds apart, and each request saved it in its own words.
    it("tells later requests in the call which questions it already saved", async () => {
      const { model, calls } = scriptedModel([
        toolCall("searchKnowledge", { query: "allergy testing" }),
        reply(JSON.stringify(fields)),
        toolCall("searchKnowledge", { query: "allergy panel" }),
        reply(JSON.stringify({ ...fields, unansweredQuestion: "" })),
      ]);
      const agent = createConversationAgent({
        model,
        context: { domain: { db: {} as never }, snapshot, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } },
        directToolAnswers: true,
        structuredLiveAnswers: true,
      });
      const timings: DelegationTiming[] = [];
      new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
      const socket = sockets.at(-1)!;
      for (const [index, caller] of ["Do you do allergy testing?", "So can I get an allergy panel there or not?"].entries()) {
        socket.emit("session.input_transcript.delta", { delta: ` ${caller}`, start_ms: index * 4_000, end_ms: index * 4_000 + 1_000 });
        socket.emit("session.delegation.created", { delegation: { id: `item_${index + 1}` }, offset_ms: index * 4_000 + 900 });
        await vi.waitFor(() => expect(timings).toHaveLength(index + 1));
      }

      const saved = "Questions this call already put on the team's list of unanswered questions. When the caller asks about one of them again, in other words or in more detail, leave it out of unansweredQuestion:\n- Do you do allergy testing?";
      expect(JSON.stringify(calls[0]!.prompt)).not.toContain("already put on the team's list");
      expect(JSON.stringify(calls[2]!.prompt)).toContain(JSON.stringify(saved).slice(1, -1));
      await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
    });

    // A long call can save many, and the model writes each question.
    it("lists the latest 10 saved questions, each on one line and cut to what the list keeps", async () => {
      const questions = Array.from({ length: 11 }, (_unused, index) => (index === 10 ? `Question 11?\nAnd ${"more ".repeat(80)}` : `Question ${index + 1}?`));
      const { model, calls } = scriptedModel([
        ...questions.flatMap((question) => [toolCall("searchKnowledge", { query: question }), reply(JSON.stringify({ ...fields, unansweredQuestion: question }))]),
        reply(JSON.stringify({ ...fields, unansweredQuestion: "" })),
      ]);
      const agent = createConversationAgent({
        model,
        context: { domain: { db: {} as never }, snapshot, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } },
        directToolAnswers: true,
        structuredLiveAnswers: true,
      });
      const timings: DelegationTiming[] = [];
      new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
      const socket = sockets.at(-1)!;
      for (let index = 0; index <= questions.length; index += 1) {
        socket.emit("session.input_transcript.delta", { delta: ` Another question ${index + 1}.`, start_ms: index * 4_000, end_ms: index * 4_000 + 1_000 });
        socket.emit("session.delegation.created", { delegation: { id: `item_${index + 1}` }, offset_ms: index * 4_000 + 900 });
        await vi.waitFor(() => expect(timings).toHaveLength(index + 1));
      }

      const prompt = (calls.at(-1)!.prompt.at(-1)!.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
      const list = prompt.split("leave it out of unansweredQuestion:\n")[1]!.split("\n\n")[0]!.split("\n");
      expect(list).toHaveLength(10);
      expect(list.slice(0, 9)).toEqual(questions.slice(1, 10).map((question) => `- ${question}`));
      expect(list[9]).toBe(`- ${`Question 11? And ${"more ".repeat(80)}`.slice(0, 300)}`);
    });
  });

  // An endpoint without structured answers keeps the tool. The loop stops
  // when the model saves the question and writes its reply in the same step.
  it("saves with the tool and speaks the reply written in the same step, without structured answers", async () => {
    const saveAndReply: LanguageModelV4GenerateResult = {
      content: [{ type: "tool-call", toolCallId: "call_save", toolName: "saveUnansweredQuestion", input: JSON.stringify({ question: "Do you do allergy testing?" }) }, { type: "text", text: "The clinic doesn't list allergy testing." }],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage,
      warnings: [],
    };
    const { timing, commentary, calls } = await delegate([toolCall("searchKnowledge", { query: "allergy testing" }), saveAndReply, reply("unused")], "Do you do allergy testing?");

    expect(calls).toHaveLength(2);
    await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
    expect(commentary.content).toBe("The clinic doesn't list allergy testing.");
    expect(timing).toMatchObject({ tools: ["searchKnowledge", "saveUnansweredQuestion"], modelSteps: 2, directAnswer: false, failed: false });
  });

  // Without a search, the tool refuses the save and tells the agent to search
  // first, so the agent searches and writes its reply again.
  it("refuses a save with no search first, then searches and saves, without structured answers", async () => {
    const saveAndReply = (text: string): LanguageModelV4GenerateResult => ({
      content: [{ type: "tool-call", toolCallId: `call_save_${text.length}`, toolName: "saveUnansweredQuestion", input: JSON.stringify({ question: "Do you do allergy testing?" }) }, { type: "text", text }],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage,
      warnings: [],
    });
    const { timing, commentary, calls } = await delegate([saveAndReply("I don't know."), toolCall("searchKnowledge", { query: "allergy testing" }), saveAndReply("The clinic doesn't list allergy testing."), reply("unused")], "Do you do allergy testing?");

    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[1]!.prompt)).toContain("search for it with searchKnowledge first");
    await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
    expect(commentary.content).toBe("The clinic doesn't list allergy testing.");
    expect(timing).toMatchObject({ tools: ["saveUnansweredQuestion", "searchKnowledge", "saveUnansweredQuestion"], modelSteps: 3, failed: false });
  });

  it("still speaks a reply the model wrote as plain sentences", async () => {
    const { timing, commentary } = await delegate([reply("We're open until 5 on Friday.")], "When do you close Friday?", { structuredLiveAnswers: true });

    expect(commentary.content).toBe("We're open until 5 on Friday.");
    expect(timing).toMatchObject({ failed: false });
  });

  // A lookup goes back to the model, which answers what the caller asked.
  // Spoken as it was, the services list came back instead of a booking.
  it("writes the answer from a lookup with the model", async () => {
    const { timing, commentary, calls } = await delegate([toolCall("getBusinessServices"), reply("We offer checkups and vaccinations.")], "What services do you offer?");

    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]!.prompt)).toContain("A routine visit with a family doctor.");
    expect(commentary).toMatchObject({ delegation_id: "item_1", content: "We offer checkups and vaccinations." });
    expect(timing).toMatchObject({ tools: ["getBusinessServices"], modelSteps: 2, directAnswer: false, failed: false });
  });

  it("confirms a saved message without a second model call", async () => {
    const { timing, commentary, calls } = await delegate([toolCall("takeMessage", { message: "Billing question, please call back.", callerName: "Sam Lee" }), reply("unused")], "Can billing call me back? I'm Sam Lee.");

    expect(calls).toHaveLength(1);
    expect(domain.takeMessageForStaff).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: "Billing question, please call back.", callbackPhone: "+14165550134", callId: "call_1", channel: "voice" }));
    expect(commentary.content).toBe(`The message is saved for the team: "Billing question, please call back". The team will follow up. ${MESSAGE_ALREADY_OFFERED}`);
    expect(timing).toMatchObject({ tools: ["takeMessage"], modelSteps: 1, directAnswer: true });
  });

  // Only the backend can transfer, and the REFER waits for GPT-Live to say
  // it's connecting the caller, so the transfer is announced without a second
  // model step, with structured answers too.
  it("starts a transfer and announces it at once, with structured answers", async () => {
    const transfer = vi.fn(async (_destination: string) => true);
    const withTransfers = { ...snapshot, transferPolicy: { mode: "on_request" as const, transferNumber: "+14165550199" } };
    const { timing, commentary, calls } = await delegate([toolCall("transferCall", { callerRequested: true, urgent: false }), reply("unused")], "Can I speak to someone at the front desk?", { structuredLiveAnswers: true, transfer, snapshot: withTransfers });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools?.map((tool) => tool.name)).toContain("transferCall");
    expect(transfer).toHaveBeenCalledWith("+14165550199");
    expect(commentary.content).toBe("The call is being transferred to a person at the business now.");
    expect(timing).toMatchObject({ tools: ["transferCall"], modelSteps: 1, directAnswer: true, failed: false });
    expect(domain.recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  // A refused transfer goes back to the model, so GPT-Live never hears it's connecting.
  it("lets the model answer a transfer the rules refuse, without announcing one", async () => {
    const transfer = vi.fn(async (_destination: string) => true);
    const urgentOnly = { ...snapshot, transferPolicy: { mode: "on_urgent" as const, transferNumber: "+14165550199" } };
    const fields = { answer: "I can't connect you right now.", nextStep: "Would you like me to take a message for the team?", nextStepOffersMessage: true, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false, unansweredQuestion: "" };
    const { timing, commentary, calls } = await delegate([toolCall("transferCall", { callerRequested: true, urgent: false }), reply(JSON.stringify(fields))], "Can I speak to someone?", { structuredLiveAnswers: true, transfer, snapshot: urgentOnly });

    expect(calls).toHaveLength(2);
    expect(transfer).not.toHaveBeenCalled();
    expect(commentary.content).toBe("I can't connect you right now. Would you like me to take a message for the team?");
    expect(commentary.content).not.toMatch(/transferred|connecting/);
    expect(timing).toMatchObject({ tools: ["transferCall"], modelSteps: 2, directAnswer: false, failed: false });
  });

  // GPT-Live delegates the caller's answer about texts, and only the backend saves it.
  it("saves a phone caller's answer about texts, then answers with the model, with structured answers", async () => {
    const fields = { answer: "Got it, you won't get texts about your appointments.", nextStep: "", nextStepOffersMessage: false, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false, unansweredQuestion: "" };
    const { timing, commentary, calls } = await delegate([toolCall("recordTextPreference", { answer: "declined" }), reply(JSON.stringify(fields))], "No texts, please.", { structuredLiveAnswers: true });

    expect(calls[0]!.tools?.map((tool) => tool.name)).toContain("recordTextPreference");
    expect(domain.recordTextConsentForCaller).toHaveBeenCalledWith(expect.anything(), { businessId: snapshot.businessId, callId: "call_1", callerPhone: "+14165550134", answer: "declined" });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]!.prompt)).toContain("Saved: the number calling won't get texts about its appointments.");
    expect(commentary.content).toBe("Got it, you won't get texts about your appointments.");
    expect(timing).toMatchObject({ tools: ["recordTextPreference"], modelSteps: 2, directAnswer: false, failed: false });
    expect(domain.recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  it("lets the model phrase a message that failed to save", async () => {
    domain.takeMessageForStaff.mockRejectedValueOnce(new Error("database unavailable"));
    const { timing, commentary, calls } = await delegate([toolCall("takeMessage", { message: "Call back." }), reply("Sorry, I couldn't save that. Could you call back later?")], "Please have someone call me.");

    expect(calls).toHaveLength(2);
    expect(commentary.content).toBe("Sorry, I couldn't save that. Could you call back later?");
    expect(timing).toMatchObject({ modelSteps: 2, directAnswer: false });
  });

  // Passed on raw, one passage fit, and French page text pulled callers into French.
  it("writes a knowledge answer from all six passages, in the caller's language", async () => {
    const passages = [
      { title: "Pricing", content: "Starter costs $30 a month for 150 minutes." },
      { title: "Pricing (Pro)", content: "Pro costs $100 a month for 500 minutes." },
      { title: "Tarifs", content: "Les minutes supplémentaires coûtent 0,20 $." },
      { title: "Free plan", content: "The Free plan includes 30 minutes." },
      { title: "Self-hosting", content: "Self-hosting is free under the open-source license." },
      { title: "Billing", content: "Plans renew monthly and can be cancelled anytime." },
    ];
    domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "found", matches: passages });
    const answer = "Starter cuesta 30 dólares al mes por 150 minutos, y Pro 100 dólares por 500.";
    const { timing, commentary, calls } = await delegate([toolCall("searchKnowledge", { query: "plan prices" }), reply(answer)], "¿Cuánto cuestan los planes? Quiero saber el precio, por favor.", { language: "English" });

    expect(calls).toHaveLength(2);
    const answerPrompt = JSON.stringify(calls[1]!.prompt);
    for (const passage of passages) expect(answerPrompt).toContain(passage.content);
    expect(JSON.stringify(calls[0]!.prompt)).toContain("The caller is speaking Spanish. Write your answer in Spanish, whatever language the knowledge passages and business facts are in.");
    expect(JSON.stringify(calls[0]!.prompt)).toContain("use every passage that bears on the question");
    expect(commentary.content).toBe(answer);
    expect(timing).toMatchObject({ tools: ["searchKnowledge"], modelSteps: 2, directAnswer: false });
  });

  it("answers in the call's language until the caller's words show another", async () => {
    const { calls } = await delegate([reply("Sure.")], "Okay.", { language: "French" });
    expect(JSON.stringify(calls[0]!.prompt)).toContain("The caller is speaking French.");
  });

  // Answered with a fixed line, an empty search said "nothing" to a question
  // the profile or general knowledge could answer.
  it("lets the model answer after a search that finds nothing", async () => {
    domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "empty", matches: [] });
    const answer = "A root canal removes infected tissue from inside a tooth. That's general information; the dentist decides what you need at an exam.";
    const { timing, commentary, calls } = await delegate([toolCall("searchKnowledge", { query: "root canal" }), reply(answer)], "What's a root canal?");

    expect(calls).toHaveLength(2);
    expect(commentary.content).toBe(answer);
    expect(timing).toMatchObject({ tools: ["searchKnowledge"], modelSteps: 2, directAnswer: false });
  });

  // Search found pages near the topic, none with the answer. Before, the agent
  // said it didn't have the detail and the question never reached the list.
  it("saves a question the passages found don't answer, then writes the reply", async () => {
    domain.searchKnowledgeEvidence.mockResolvedValueOnce({ outcome: "found", matches: [{ title: "Open source", content: "The source code is public and can be self-hosted." }] });
    const { timing, commentary, calls } = await delegate([
      toolCall("searchKnowledge", { query: "license terms for reselling" }),
      toolCall("saveUnansweredQuestion", { question: "Which license is it under, and can I resell it?" }),
      reply("The code is public and can be self-hosted, but I don't have the license terms for reselling. Would you like me to take a message?"),
    ], "Is there any rule that stops me from reselling it?", { browser: true });

    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[0]!.prompt)).toContain("save that part with saveUnansweredQuestion");
    await vi.waitFor(() => expect(domain.recordUnansweredQuestion).toHaveBeenCalledTimes(1));
    expect(domain.recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: snapshot.businessId, question: "Which license is it under, and can I resell it?", channel: "web_voice", callId: "call_web", conversationId: "conversation_web" });
    expect(commentary.content).toBe("The code is public and can be self-hosted, but I don't have the license terms for reselling. Would you like me to take a message?");
    expect(timing).toMatchObject({ tools: ["searchKnowledge", "saveUnansweredQuestion"], modelSteps: 3, directAnswer: false });
  });

  it("phrases tool results with the model when direct answers are off", async () => {
    const { timing, commentary, calls } = await delegate([toolCall("getBusinessServices"), reply("We offer checkups and vaccinations.")], "What services do you offer?", { directToolAnswers: false });

    expect(calls).toHaveLength(2);
    expect(commentary.content).toBe("We offer checkups and vaccinations.");
    expect(timing).toMatchObject({ modelSteps: 2, directAnswer: false });
  });

  // GPT-Live says its goodbye when it hears the call is ending.
  it("ends the call for a caller who is done with one model call, and tells GPT-Live the call is ending", async () => {
    const hangup = vi.fn(async () => undefined);
    const { timing, commentary, calls, sent } = await delegate([toolCall("endCall", { reason: "caller_finished" }), reply("unused")], "No, that's everything. Bye!", { hangup });

    expect(hangup).toHaveBeenCalledWith("caller_finished");
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.prompt)).toContain("end the call with endCall and the reason caller_finished, and don't write a reply");
    expect(commentary).toMatchObject({ delegation_id: "item_1", content: "The call is ending." });
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "session.thinking.append" }));
    expect(timing).toMatchObject({ tools: ["endCall"], directAnswer: true, endedCall: true });
  });

  it("counts a plain reply as one model step", async () => {
    const { timing, commentary } = await delegate([reply("Who should the team ask for?")], "Can someone call me back?");

    expect(commentary.content).toBe("Who should the team ask for?");
    expect(timing).toMatchObject({ tools: [], modelSteps: 1, directAnswer: false });
  });

  it("shows the next request what earlier requests already did, so a change doesn't repeat an action", async () => {
    const { model, calls } = scriptedModel([toolCall("takeMessage", { message: "Call back about billing." }), reply("Who should the team ask for?")]);
    const agent = createConversationAgent({
      model,
      context: { domain: { db: {} as never }, snapshot, channel: "voice", callerPhone: "+14165550134", callId: "call_1", callControl: { hangup: vi.fn(async () => undefined) } },
      directToolAnswers: true,
    });
    const timings: DelegationTiming[] = [];
    new LiveCallController({ client: { live: { sessions: { hangup: vi.fn() } } } as never, sessionId: "live_1", phone: true, setup: { agent }, onDelegation: (timing) => timings.push(timing) }).start();
    const socket = sockets.at(-1)!;
    socket.emit("session.input_transcript.delta", { delta: "Can billing call me back?", start_ms: 0, end_ms: 1_000 });
    socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 900 });
    await vi.waitFor(() => expect(timings).toHaveLength(1));
    socket.emit("session.input_transcript.delta", { delta: " Actually, make that about my invoice.", start_ms: 3_000, end_ms: 4_000 });
    socket.emit("session.delegation.created", { delegation: { id: "item_2" }, offset_ms: 3_900 });
    await vi.waitFor(() => expect(timings).toHaveLength(2));

    const secondPrompt = JSON.stringify(calls[1]!.prompt);
    expect(secondPrompt).toContain("Actions already taken in this call");
    expect(secondPrompt).toContain("takeMessage");
  });
});
