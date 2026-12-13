import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { demoSnapshot, type BusinessContextSnapshot } from "@lobbystack/shared";

const mocks = vi.hoisted(() => ({
  readJson: vi.fn(),
  resolveWidgetSessionAccess: vi.fn(),
  enforceWidgetRateLimits: vi.fn(),
  requestIpHash: vi.fn(),
  registerWidgetVisitor: vi.fn(),
  getOrCreateWidgetConversation: vi.fn(),
  returnQuietTeamChat: vi.fn(),
  announceLateWidgetReply: vi.fn(),
  appendMessage: vi.fn(),
  queueOperatorAlert: vi.fn(),
  getCachedBusinessSnapshot: vi.fn(),
  getBusinessSnapshotForAgent: vi.fn(),
  loadWidgetChatHistory: vi.fn(),
  recordAiGenerationEvent: vi.fn(),
  recordAgentReplyFinished: vi.fn(),
  loadWidgetChatLimits: vi.fn(),
  findCurrentWidgetConversationId: vi.fn(),
  canStartWidgetChat: vi.fn(),
  admitWidgetChatMessage: vi.fn(),
  recordWidgetChatRefusal: vi.fn(),
  createAgentModel: vi.fn(),
  createConversationAgent: vi.fn(),
}));

vi.mock("@lobbystack/domain", () => ({
  announceLateWidgetReply: mocks.announceLateWidgetReply,
  appendMessage: mocks.appendMessage,
  getOrCreateWidgetConversation: mocks.getOrCreateWidgetConversation,
  getCachedBusinessSnapshot: mocks.getCachedBusinessSnapshot,
  getBusinessSnapshotForAgent: mocks.getBusinessSnapshotForAgent,
  loadWidgetChatHistory: mocks.loadWidgetChatHistory,
  recordAgentReplyFinished: mocks.recordAgentReplyFinished,
  recordAiGenerationEvent: mocks.recordAiGenerationEvent,
  registerWidgetVisitor: mocks.registerWidgetVisitor,
  loadWidgetChatLimits: mocks.loadWidgetChatLimits,
  findCurrentWidgetConversationId: mocks.findCurrentWidgetConversationId,
  canStartWidgetChat: mocks.canStartWidgetChat,
  admitWidgetChatMessage: mocks.admitWidgetChatMessage,
  recordWidgetChatRefusal: mocks.recordWidgetChatRefusal,
  WIDGET_CHAT_AI_OPERATION: "widget.chat",
  returnQuietTeamChat: mocks.returnQuietTeamChat,
  queueOperatorAlert: mocks.queueOperatorAlert,
}));

vi.mock("@lobbystack/agent-core/model", async (original) => ({
  ...await original<typeof import("@lobbystack/agent-core/model")>(),
  createAgentModel: mocks.createAgentModel,
  describeAgentUsage: (raw: { inputTokens?: number; outputTokens?: number } | undefined, latencyMs: number) => ({ provider: "test", model: "test", latencyMs, ...raw }),
}));

vi.mock("@lobbystack/agent-core/agent", () => ({
  createConversationAgent: mocks.createConversationAgent,
}));

function agentStreaming(textStream: AsyncIterable<string>, finishReason = "stop", steps: Array<{ text?: string }> = [{}]) {
  return { stream: vi.fn().mockResolvedValue({ textStream, totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }), finishReason: Promise.resolve(finishReason), steps: Promise.resolve(steps) }) };
}

/** An agent whose reply streams word by word, each once its gate opens. */
function agentReplyingIn(words: string[], gates: Array<Promise<void>> = []) {
  mocks.loadWidgetChatHistory.mockResolvedValue([{ id: "m1", direction: "inbound", body: "Are you open on Sunday?", createdAt: new Date() }]);
  return {
    stream: vi.fn(async (options: { abortSignal?: AbortSignal }) => ({
      textStream: (async function* () {
        for (const [index, word] of words.entries()) {
          await gates[index];
          // Like the request to the model provider, an aborted signal ends the reply.
          options.abortSignal?.throwIfAborted();
          yield word;
        }
      })(),
      totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      finishReason: Promise.resolve("stop"),
      steps: Promise.resolve([{}]),
    })),
  };
}

vi.mock("@/lib/api-helpers", () => ({
  readJson: mocks.readJson,
}));

vi.mock("@/lib/domain-context", () => ({
  createWorkerDomainContext: () => ({ db: {} }),
}));

vi.mock("@/lib/widget-access", () => ({
  resolveWidgetSessionAccess: mocks.resolveWidgetSessionAccess,
}));

vi.mock("@/lib/widget-keys", () => ({
  requestIpHash: mocks.requestIpHash,
}));

vi.mock("@/lib/widget-policy", () => ({
  enforceWidgetRateLimits: mocks.enforceWidgetRateLimits,
}));

import { POST } from "../../app/api/widget/chat/route";

const businessId = "00000000-0000-4000-8000-000000000001";
const widgetKeyId = "00000000-0000-4000-8000-000000000002";
const conversationId = "00000000-0000-4000-8000-000000000003";
const visitorId = "00000000-0000-4000-8000-000000000004";
const inboundMessageId = "00000000-0000-4000-8000-000000000005";

const session = {
  businessId,
  widgetKeyId,
  keyHash: "hash",
  origin: "https://example.com",
  key: { status: "active", allowedOrigins: ["https://example.com"] },
  businessName: "Maple Family Clinic",
  businessSlug: "maple-clinic",
  defaultLocale: "en" as const,
  config: {},
  visitorId,
};

function widgetRequest(overrides: Record<string, unknown> = {}, signal?: AbortSignal): Request {
  mocks.readJson.mockResolvedValue({
    visitorId,
    messageId: "00000000-0000-4000-8000-000000000006",
    content: "Hi, I would like to book a checkup.",
    ...overrides,
  });
  return new Request("https://app.example.test/api/widget/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    ...(signal ? { signal } : {}),
  });
}

function savedReplies() {
  return mocks.appendMessage.mock.calls.map(([, message]) => message as { direction: string; body: string }).filter((message) => message.direction === "outbound");
}

async function readSse(response: Response): Promise<string> {
  return await response.text();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session });
  mocks.enforceWidgetRateLimits.mockResolvedValue({ allowed: true });
  mocks.requestIpHash.mockReturnValue("ip-hash");
  mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "ai_active" });
  mocks.getBusinessSnapshotForAgent.mockImplementation(async (_context: unknown, input: { loaded: BusinessContextSnapshot }) => input.loaded);
  mocks.returnQuietTeamChat.mockResolvedValue("human_handoff");
  mocks.announceLateWidgetReply.mockResolvedValue(undefined);
  mocks.appendMessage.mockResolvedValue(inboundMessageId);
  mocks.queueOperatorAlert.mockResolvedValue(undefined);
  mocks.recordAiGenerationEvent.mockResolvedValue("event-id");
  mocks.loadWidgetChatLimits.mockResolvedValue({ visitorMessagesPerConversation: 50, monthlyAiSpendCapCents: null, challengeRequired: false, rateTier: "paid" });
  mocks.findCurrentWidgetConversationId.mockResolvedValue(conversationId);
  mocks.canStartWidgetChat.mockResolvedValue({ allowed: true, plan: "starter" });
  mocks.admitWidgetChatMessage.mockResolvedValue({ allowed: true, plan: "starter" });
  mocks.recordWidgetChatRefusal.mockResolvedValue(undefined);
  mocks.createAgentModel.mockReturnValue({ modelId: "test" });
  mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { yield "Thanks"; })()));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/widget/chat", () => {
  it("rejects when the widget key cannot be resolved", async () => {
    mocks.resolveWidgetSessionAccess.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "nope" }), { status: 401, headers: { "content-type": "application/json" } }),
    });
    const response = await POST(widgetRequest());
    expect(response.status).toBe(401);
    expect(mocks.appendMessage).not.toHaveBeenCalled();
  });

  /** The one answer every refusal gets, which says nothing about why. */
  async function expectNeutralRefusal(response: Response) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "The chat isn't available right now.", code: "chat_unavailable" });
    expect(mocks.appendMessage).not.toHaveBeenCalled();
    expect(mocks.queueOperatorAlert).not.toHaveBeenCalled();
    expect(mocks.createConversationAgent).not.toHaveBeenCalled();
  }

  it.each([[429, "widget_rate_limited"], [503, "widget_rate_limit_unavailable"]])("refuses past the rate limits (%s) with the neutral answer", async (status, code) => {
    mocks.enforceWidgetRateLimits.mockResolvedValue({ allowed: false, status, code, reason: "rate_limit_visitor_hour" });
    await expectNeutralRefusal(await POST(widgetRequest()));
    expect(mocks.getOrCreateWidgetConversation).not.toHaveBeenCalled();
  });

  it("holds chat to the rate limits of the business's plan", async () => {
    mocks.loadWidgetChatLimits.mockResolvedValue({ visitorMessagesPerConversation: 20, monthlyAiSpendCapCents: 100, challengeRequired: true, rateTier: "free" });
    await readSse(await POST(widgetRequest()));
    expect(mocks.enforceWidgetRateLimits).toHaveBeenCalledWith({ businessId, widgetKeyId, visitorId, ipHash: "ip-hash", operation: "chat", tier: "free" });
  });

  it("refuses a message longer than 1,000 characters before anything else", async () => {
    const response = await POST(widgetRequest({ content: "a".repeat(1_001) }));
    expect(response.status).toBe(400);
    expect(mocks.resolveWidgetSessionAccess).not.toHaveBeenCalled();
    expect(mocks.appendMessage).not.toHaveBeenCalled();
    expect((await POST(widgetRequest({ content: "a".repeat(1_000) }))).status).toBe(200);
  });

  it.each(["message_cap", "ai_spend_cap", "chat_allowance"] as const)("doesn't save, alert or answer a message refused on %s, and records why", async (reason) => {
    mocks.admitWidgetChatMessage.mockResolvedValue({ allowed: false, reason, plan: "free_cloud" });
    await expectNeutralRefusal(await POST(widgetRequest()));
    expect(mocks.recordWidgetChatRefusal).toHaveBeenCalledWith(expect.anything(), { businessId, plan: "free_cloud", reason });
  });

  it("starts no chat for a first message it would refuse", async () => {
    mocks.findCurrentWidgetConversationId.mockResolvedValue(null);
    mocks.canStartWidgetChat.mockResolvedValue({ allowed: false, reason: "chat_allowance", plan: "free_cloud" });
    await expectNeutralRefusal(await POST(widgetRequest()));
    expect(mocks.getOrCreateWidgetConversation).not.toHaveBeenCalled();
    expect(mocks.recordWidgetChatRefusal).toHaveBeenCalledWith(expect.anything(), { businessId, plan: "free_cloud", reason: "chat_allowance" });
  });

  it("checks a message against the limits before saving it", async () => {
    await readSse(await POST(widgetRequest()));
    expect(mocks.admitWidgetChatMessage).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId, answeredByAgent: true });
    expect(mocks.admitWidgetChatMessage.mock.invocationCallOrder[0]).toBeLessThan(mocks.appendMessage.mock.invocationCallOrder[0]!);
    expect(mocks.admitWidgetChatMessage.mock.invocationCallOrder[0]).toBeLessThan(mocks.queueOperatorAlert.mock.invocationCallOrder[0]!);
  });

  it("suppresses the AI reply and alerts when the conversation is on human handoff", async () => {
    mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session: { ...session, config: { liveChat: { enabled: true } } } });
    mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "human_handoff" });
    const response = await POST(widgetRequest());
    const body = await readSse(response);
    expect(response.status).toBe(200);
    expect(mocks.appendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.appendMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ direction: "inbound", channel: "web_chat" }));
    expect(mocks.queueOperatorAlert).toHaveBeenCalled();
    expect(mocks.createAgentModel).not.toHaveBeenCalled();
    expect(body).toContain("human_handoff");
    // The team is still in the chat.
    expect(mocks.returnQuietTeamChat).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId });
    // The team answers, so the message spends no AI and reserves no chat, but still counts toward the cap.
    expect(mocks.admitWidgetChatMessage).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId, answeredByAgent: false });
  });

  it("answers in a chat the team took over and then went quiet in, when the widget has live chat on", async () => {
    mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session: { ...session, config: { liveChat: { enabled: true } } } });
    mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "human_handoff" });
    mocks.returnQuietTeamChat.mockResolvedValue("ai_active");
    mocks.createConversationAgent.mockReturnValue(agentReplyingIn(["We're open Sunday."]));

    const body = await readSse(await POST(widgetRequest()));

    expect(body).toContain("We're open Sunday.");
    expect(body).toContain('"messageMetadata":{"automationState":"ai_active"}');
    expect(savedReplies()).toEqual([expect.objectContaining({ body: "We're open Sunday.", aiGenerated: true })]);
  });

  it("keeps a chat the team paused paused when the widget has live chat off, however long the team stays quiet", async () => {
    mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "human_handoff" });
    // The team would count as quiet if anything asked.
    mocks.returnQuietTeamChat.mockResolvedValue("ai_active");

    const body = await readSse(await POST(widgetRequest()));

    expect(mocks.returnQuietTeamChat).not.toHaveBeenCalled();
    expect(mocks.createAgentModel).not.toHaveBeenCalled();
    expect(mocks.createConversationAgent).not.toHaveBeenCalled();
    expect(body).toContain('"messageMetadata":{"automationState":"human_handoff"}');
    expect(savedReplies()).toEqual([]);
  });

  it("doesn't check on the team in a chat the agent has", async () => {
    await readSse(await POST(widgetRequest()));
    expect(mocks.returnQuietTeamChat).not.toHaveBeenCalled();
  });

  it("saves the visitor's message without saving the visitor, which its session did", async () => {
    await readSse(await POST(widgetRequest()));
    expect(mocks.appendMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ conversationId, direction: "inbound", channel: "web_chat" }));
    expect(mocks.registerWidgetVisitor).not.toHaveBeenCalled();
  });

  /** Sends a chat request and reads its reply up to `words`, as the visitor's browser does. */
  async function readReplyUntil(words: string, connection: AbortController) {
    const response = await POST(widgetRequest({}, connection.signal));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes(words)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`The reply ended before its first words: ${received}`);
      received += decoder.decode(value, { stream: true });
    }
    return reader;
  }

  it("stops the model when the visitor leaves mid-reply, and saves the words they saw", async () => {
    mocks.appendMessage.mockImplementation(async (_context: unknown, message: { direction: string }) => message.direction === "outbound" ? "reply-1" : inboundMessageId);
    let openRest!: () => void;
    const rest = new Promise<void>((resolve) => { openRest = resolve; });
    const agent = agentReplyingIn(["We're open ", "Sunday 10 to 4."], [Promise.resolve(), rest]);
    mocks.createConversationAgent.mockReturnValue(agent);
    const connection = new AbortController();
    const reader = await readReplyUntil("We're open", connection);

    // The visitor clicks a link on the site: the browser drops the request.
    connection.abort();
    await reader.cancel();
    openRest();

    // The model call got the request's signal, so the provider request ends with it.
    expect(agent.stream.mock.calls[0]![0].abortSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(savedReplies()).toEqual([expect.objectContaining({ body: "We're open ", aiGenerated: true })]));
    // The widget on the next page hears about the reply, in case it loaded the chat first.
    await vi.waitFor(() => expect(mocks.announceLateWidgetReply).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId, messageId: "reply-1" }));
    await vi.waitFor(() => expect(mocks.recordAiGenerationEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ conversationId, messageId: "reply-1", inputTokens: 1, outputTokens: 1, isError: true, error: "request_aborted" })));
    // Told apart from a reply the output cap cut: the visitor left, and saw what was saved.
    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledOnce();
    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId, channel: "web_chat", finishReason: "aborted", visitorLeft: true, steps: 1, outputTokens: 1, reasoningTokens: undefined, durationMs: expect.any(Number) });
  });

  it("saves nothing when the visitor leaves before the reply's first words", async () => {
    let openReply!: () => void;
    const reply = new Promise<void>((resolve) => { openReply = resolve; });
    const agent = agentReplyingIn(["We're open Sunday."], [reply]);
    mocks.createConversationAgent.mockReturnValue(agent);
    const connection = new AbortController();
    const reader = await readReplyUntil('"type":"text-start"', connection);

    connection.abort();
    await reader.cancel();
    openReply();

    await vi.waitFor(() => expect(mocks.recordAiGenerationEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ conversationId, isError: true, error: "request_aborted" })));
    expect(agent.stream.mock.calls[0]![0].abortSignal?.aborted).toBe(true);
    expect(savedReplies()).toEqual([]);
    expect(mocks.announceLateWidgetReply).not.toHaveBeenCalled();
    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ conversationId, finishReason: "aborted", visitorLeft: true }));
  });

  it("doesn't announce a reply the visitor stayed for", async () => {
    mocks.createConversationAgent.mockReturnValue(agentReplyingIn(["We're open ", "Sunday 10 to 4."]));
    const body = await readSse(await POST(widgetRequest()));
    expect(body).toContain("Sunday 10 to 4.");
    expect(savedReplies()).toEqual([expect.objectContaining({ body: "We're open Sunday 10 to 4." })]);
    expect(mocks.announceLateWidgetReply).not.toHaveBeenCalled();
  });

  it("queues one operator alert per conversation and day, not one per message", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T15:00:00Z"));
    mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "human_handoff" });
    await POST(widgetRequest());
    await POST(widgetRequest({ content: "Can someone call me?" }));
    vi.useRealTimers();
    const keys = mocks.queueOperatorAlert.mock.calls.map(([, input]) => (input as { eventKey: string }).eventKey);
    expect(keys).toEqual([`widget-chat:${conversationId}:2026-10-09`, `widget-chat:${conversationId}:2026-10-09`]);
  });

  it("returns a configuration error before reserving chat allowance", async () => {
    mocks.createAgentModel.mockReturnValue(undefined);
    const response = await POST(widgetRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "ai_provider_unavailable" });
    expect(mocks.admitWidgetChatMessage).not.toHaveBeenCalled();
  });

  it("stores the key's agent on the chat and answers as the agent the chat names", async () => {
    vi.stubEnv("AI_CHAT_API_KEY", "test-api-key");
    mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session: { ...session, agentId: "agent_of_key" } });
    mocks.getOrCreateWidgetConversation.mockResolvedValue({ conversationId, automationState: "ai_active", agentId: "agent_of_chat" });
    const stored = { businessId } as BusinessContextSnapshot;
    const projected = { businessId, chatInstructions: "Evening desk" } as BusinessContextSnapshot;
    mocks.getCachedBusinessSnapshot.mockResolvedValue(stored);
    mocks.getBusinessSnapshotForAgent.mockResolvedValue(projected);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { yield "Hello"; })()));
    await readSse(await POST(widgetRequest()));
    expect(mocks.getOrCreateWidgetConversation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentId: "agent_of_key" }));
    expect(mocks.getBusinessSnapshotForAgent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentId: "agent_of_chat", loaded: stored }));
    expect(mocks.createConversationAgent.mock.calls[0]?.[0].context.snapshot).toBe(projected);
  });

  it("streams an AI reply and persists the outbound message when automation is active", async () => {
    vi.stubEnv("AI_CHAT_API_KEY", "test-api-key");
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () {
      yield "Thanks";
      yield " for reaching out!";
    })()));

    const response = await POST(widgetRequest());
    const body = await readSse(response);
    expect(response.status).toBe(200);
    expect(body).toContain("text-delta");
    expect(body).toContain("Thanks");
    expect(body).toContain("for reaching out!");
    expect(mocks.appendMessage).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ direction: "outbound", channel: "web_chat", aiGenerated: true }));
    expect(mocks.createConversationAgent).toHaveBeenCalledWith(expect.objectContaining({ context: expect.objectContaining({ channel: "web_chat", conversationId }) }));
    await vi.waitFor(() => expect(mocks.recordAiGenerationEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      businessId,
      conversationId,
      isStreaming: true,
      provider: "test",
      model: "test",
    })));
  });

  it("records how the reply finished, with counts and no text", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { yield "We're open Sunday."; })(), "stop"));

    await readSse(await POST(widgetRequest()));

    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledOnce();
    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledWith(expect.anything(), { businessId, conversationId, channel: "web_chat", finishReason: "stop", visitorLeft: false, steps: 1, outputTokens: 1, reasoningTokens: undefined, durationMs: expect.any(Number) });
  });

  // Reasoning counts toward the output cap, so a step can use it up before writing any text.
  it("answers in the chat's language when the reply hits the output cap before any text", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    // eslint-disable-next-line require-yield -- the model wrote no text before the cap.
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () {})(), "length"));

    const body = await readSse(await POST(widgetRequest({ locale: "fr" })));

    const fallback = "Désolé, ma réponse a été coupée. Posez votre question à nouveau, ou laissez votre nom et votre numéro, et quelqu'un de l'équipe vous recontactera.";
    expect(body).toContain(JSON.stringify(fallback).slice(1, -1));
    expect(body).not.toContain("The chat could not be processed.");
    expect(savedReplies()).toEqual([expect.objectContaining({ body: fallback, channel: "web_chat" })]);
  });

  it("adds the cut-off reply after an earlier step's text when the last step's cut leaves nothing", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { yield "Let me check."; })(), "length", [{ text: "Let me check." }, { text: "" }]));

    const body = await readSse(await POST(widgetRequest()));

    const fallback = "Sorry, my answer got cut off. Please ask again, or leave your name and number and someone from the team will get back to you.";
    expect(body).toContain(fallback);
    expect(savedReplies()).toEqual([expect.objectContaining({ body: `Let me check.\n\n${fallback}` })]);
  });

  it("answers with the cut-off reply when the model's stream stopped early with no text", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () {})(), "interrupted"));

    await readSse(await POST(widgetRequest()));

    expect(savedReplies()).toEqual([expect.objectContaining({ body: expect.stringContaining("Sorry, my answer got cut off.") })]);
  });

  it("leaves a reply whose last step wrote text alone, whatever the finish", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { yield "We open at 9."; })(), "length", [{ text: "We open at 9." }]));

    await readSse(await POST(widgetRequest()));

    expect(savedReplies()).toEqual([expect.objectContaining({ body: "We open at 9." })]);
  });

  it("times the reply without the write that saves it", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.appendMessage.mockImplementation(async (_context: unknown, message: { direction: string }) => {
      if (message.direction === "outbound") await new Promise((resolve) => setTimeout(resolve, 50));
      return inboundMessageId;
    });

    await readSse(await POST(widgetRequest()));

    const generation = mocks.recordAiGenerationEvent.mock.calls[0]![1] as { latencyMs: number };
    const finished = mocks.recordAgentReplyFinished.mock.calls[0]![1] as { durationMs: number };
    expect(finished.durationMs).toBe(generation.latencyMs);
    expect(finished.durationMs).toBeLessThan(50);
  });

  // The real agent and the model output it hides: only the model is a fake.
  it("shows and saves a reply the output cap cut only up to its last complete sentence", async () => {
    const { createConversationAgent } = await vi.importActual<typeof import("@lobbystack/agent-core/agent")>("@lobbystack/agent-core/agent");
    const { convertArrayToReadableStream, MockLanguageModelV4 } = await import("ai/test");
    mocks.createConversationAgent.mockImplementation(createConversationAgent);
    mocks.createAgentModel.mockReturnValue(new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text_1" },
          ...["Siamo aperti ", "fino alle 18. Il taglio ", "costa $25", ".25. Se ", "vuole,"].map((delta) => ({ type: "text-delta" as const, id: "text_1", delta })),
          { type: "finish", finishReason: { unified: "length", raw: "max_output_tokens" }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 4_000, text: 40, reasoning: 3_960 } } },
        ]),
      }),
    }));
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ ...demoSnapshot, businessId });
    mocks.loadWidgetChatHistory.mockResolvedValue([{ id: "m1", direction: "inbound", body: "Quali sono gli orari?", createdAt: new Date() }]);

    const body = await readSse(await POST(widgetRequest({ locale: "it" })));

    expect(body).toContain("Siamo aperti ");
    expect(body).toContain("costa $25.25.");
    expect(body).not.toContain("Se vuole");
    expect(body).not.toContain("The chat could not be processed.");
    expect(savedReplies()).toEqual([expect.objectContaining({ body: "Siamo aperti fino alle 18. Il taglio costa $25.25.", aiGenerated: true })]);
  });

  it("keeps the error for an empty reply that didn't hit the cap", async () => {
    // eslint-disable-next-line require-yield -- the model wrote no text.
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () {})(), "stop"));
    const body = await readSse(await POST(widgetRequest()));
    expect(body).toContain("The chat could not be processed.");
    expect(savedReplies()).toEqual([]);
  });

  it.each([
    ["the business's caller language", { defaultLocale: "de" }, {}, "German"],
    ["French when the widget shows French", { defaultLocale: "de" }, { locale: "fr" }, "French"],
    ["Serbian when the widget shows Serbian", { defaultLocale: "de" }, { locale: "sr" }, "Serbian (Latin script)"],
    ["the business's language when the widget falls back to English", { defaultLocale: "nl" }, { locale: "en" }, "Dutch"],
    ["the widget's set language over the business's", { defaultLocale: "de", config: { localeOverride: "es" } }, {}, "Spanish"],
  ])("answers website chat in %s", async (_case, sessionOverrides, body, language) => {
    vi.stubEnv("AI_CHAT_API_KEY", "test-api-key");
    mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session: { ...session, ...sessionOverrides } });
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    await readSse(await POST(widgetRequest(body)));
    expect(mocks.createConversationAgent).toHaveBeenCalledWith(expect.objectContaining({ extraInstructions: `Reply in ${language} unless the visitor clearly asks to switch languages.` }));
  });

  it("lets a visitor ask for someone from the team when the widget has live chat on, and tells the widget the chat waits for them", async () => {
    mocks.resolveWidgetSessionAccess.mockResolvedValue({ ok: true, session: { ...session, config: { liveChat: { enabled: true } } } });
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);
    mocks.createConversationAgent.mockImplementation((input: { context: { liveChat?: { onTeamRequested?: () => void } } }) => ({
      stream: vi.fn(async () => {
        input.context.liveChat?.onTeamRequested?.();
        return { textStream: (async function* () { yield "I've let the team know."; })(), totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }), finishReason: Promise.resolve("stop"), steps: Promise.resolve([{}]) };
      }),
    }));

    const body = await readSse(await POST(widgetRequest({ locale: "fr" })));

    expect(mocks.createConversationAgent).toHaveBeenCalledWith(expect.objectContaining({ context: expect.objectContaining({ liveChat: expect.objectContaining({ locale: "fr" }) }) }));
    expect(body).toContain('"messageMetadata":{"automationState":"human_handoff","waitingForTeam":true}');
    expect(mocks.appendMessage).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ body: "I've let the team know.", direction: "outbound", aiGenerated: true }));
  });

  it("offers no live chat when the widget has it off", async () => {
    mocks.getCachedBusinessSnapshot.mockResolvedValue({ businessId } as BusinessContextSnapshot);
    mocks.loadWidgetChatHistory.mockResolvedValue([]);

    const body = await readSse(await POST(widgetRequest()));

    expect(mocks.createConversationAgent.mock.calls[0]![0].context).not.toHaveProperty("liveChat");
    expect(body).toContain('"messageMetadata":{"automationState":"ai_active"}');
  });

  it("does not expose provider error details in the UI stream", async () => {
    // eslint-disable-next-line require-yield -- mock generator must throw before yielding.
    mocks.createConversationAgent.mockReturnValue(agentStreaming((async function* () { throw new Error("secret provider token"); })(), "error"));
    const body = await readSse(await POST(widgetRequest()));
    expect(body).toContain("The chat could not be processed.");
    expect(body).not.toContain("secret provider token");
    await vi.waitFor(() => expect(mocks.recordAiGenerationEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      businessId,
      conversationId,
      isError: true,
      error: "generation_failed",
      provider: "unknown",
      model: "unknown",
    })));
    expect(mocks.recordAgentReplyFinished).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ conversationId, channel: "web_chat", finishReason: "error", visitorLeft: false }));
  });
});
