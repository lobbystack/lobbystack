import { EventEmitter } from "node:events";

import { countKnowledgeTokens } from "@lobbystack/domain";
import { defaultGreeting } from "@lobbystack/shared";
import { NoObjectGeneratedError } from "ai";
import type { SidebandWSClientOptions } from "openai/resources/live/sideband/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeSocket = EventEmitter & { sent: Array<Record<string, unknown>>; socket: EventEmitter; closed: boolean; options: SidebandWSClientOptions; send: (event: unknown) => void; close: () => void };
const sockets = vi.hoisted(() => [] as FakeSocket[]);

vi.mock("openai/resources/live/sideband/ws", () => ({
  SidebandWS: class extends EventEmitter {
    sent: unknown[] = [];
    socket = new EventEmitter();
    closed = false;
    options: unknown;
    constructor(_client: unknown, _parameters: unknown, options?: unknown) {
      super();
      this.options = options;
      sockets.push(this as never);
    }
    send(event: unknown) { this.sent.push(event); }
    close() { this.closed = true; }
  },
}));

import { isVoice, LiveCallController, type DelegationTiming, type GreetingEvent, type LiveCallSetup, type LiveCallSummary, type LiveCallTransferState, type LiveCallTurn } from "./callController";
import { MESSAGE_ALREADY_OFFERED, type LiveAnswer } from "./messageOffer";
import { RecentEventIds, SessionEventIds } from "./sidebandEvents";

type Generate = (options: { prompt: string; onStepEnd?: (step: unknown) => void }) => Promise<unknown>;

const reply = (text: string) => ({ text, steps: [{ toolCalls: [], toolResults: [] }] });

function setup(options: { phone?: boolean; silenceTimeoutMs?: number; silenceCheckInMs?: number;maxDurationMs?: number; topUp?: () => Promise<number>; firstEventTimeoutMs?: number; generate?: Generate; callerDone?: LiveCallSetup["callerDone"]; callerLeaving?: LiveCallSetup["callerLeaving"]; setup?: Promise<LiveCallSetup>; onGreeting?: (event: GreetingEvent) => void; refer?: ReturnType<typeof vi.fn>; handledEventIds?: RecentEventIds } = {}) {
  const generate = vi.fn(options.generate ?? (async () => ({ text: "We're open until 5.", steps: [{ toolCalls: [{ toolCallId: "call_1", toolName: "getBusinessHours" }], toolResults: [] }, { toolCalls: [], toolResults: [] }] })));
  const turns: LiveCallTurn[] = [];
  const closed: LiveCallSummary[] = [];
  const delegations: DelegationTiming[] = [];
  const transfers: LiveCallTransferState[] = [];
  const onTimeout = vi.fn();
  const hangup = vi.fn(async () => undefined);
  const refer = options.refer ?? vi.fn(async () => undefined);
  const controller = new LiveCallController({
    client: { live: { sessions: { hangup, refer } } } as never,
    sessionId: "live_1",
    phone: options.phone ?? true,
    setup: options.setup ?? { agent: { generate } as never, greeting: "Thanks for calling Northside Plumbing.", ...(options.callerDone ? { callerDone: options.callerDone } : {}), ...(options.callerLeaving ? { callerLeaving: options.callerLeaving } : {}) },
    ...(options.silenceTimeoutMs ? { silenceTimeoutMs: options.silenceTimeoutMs } : {}),
    ...(options.silenceCheckInMs ? { silenceCheckInMs: options.silenceCheckInMs } : {}),
    ...(options.maxDurationMs ? { maxDurationMs: options.maxDurationMs } : {}),
    ...(options.topUp ? { topUp: options.topUp } : {}),
    ...(options.firstEventTimeoutMs ? { firstEventTimeoutMs: options.firstEventTimeoutMs } : {}),
    ...(options.onGreeting ? { onGreeting: options.onGreeting } : {}),
    ...(options.handledEventIds ? { handledEventIds: options.handledEventIds } : {}),
    onTurn: (turn) => turns.push(turn),
    onTimeout,
    onTransfer: (state) => transfers.push(state),
    onDelegation: (timing) => delegations.push(timing),
    onClose: (summary) => closed.push(summary),
  });
  controller.start();
  return { controller, socket: sockets.at(-1)!, generate, turns, closed, delegations, transfers, onTimeout, hangup, refer };
}

const sentOfType = (socket: FakeSocket, type: string) => socket.sent.filter((event) => event.type === type) as Array<{ event_id: string; content: string; delegation_id: string | null }>;
const greetings = (socket: FakeSocket) => socket.sent.filter((event) => String(event.event_id).startsWith("greeting_")) as Array<{ event_id: string; content: string }>;
// performance.now() drives the goodbye and attach timing, so it's faked too.
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });

function delegate(socket: FakeSocket, id: string, caller: string, endMs: number) {
  socket.emit("session.input_transcript.delta", { delta: caller, start_ms: endMs - 500, end_ms: endMs });
  socket.emit("session.delegation.created", { delegation: { id }, offset_ms: endMs - 100 });
}

// 100 ms of 16-bit PCM at 24 kHz, silent or loud, base64 as the sideband reflects it.
const pcm = (amplitude: number) => {
  const samples = new Int16Array(2_400).map((_, index) => (index % 2 ? amplitude : -amplitude));
  return Buffer.from(samples.buffer).toString("base64");
};

function startSession(socket: FakeSocket) {
  socket.emit("session.started", {});
}

// What the SDK asks before it retries a dropped sideband connection.
const retryAttach = (socket: FakeSocket) => socket.options.reconnect!.onReconnecting({ attempt: 1, maxAttempts: 3, delay: 250, closeCode: 1006, parameters: undefined });

beforeEach(() => { sockets.length = 0; });
afterEach(() => { vi.useRealTimers(); });

describe("LiveCallController greeting", () => {
  // A greeting in the session's starting history left the first seconds
  // silent, so the worker sends the command the moment the session starts.
  it("sends the greeting command as soon as the session starts, in production's wording", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)).toEqual([expect.objectContaining({ type: "session.commentary.append", delegation_id: null, event_id: "greeting_1", content: 'Start the conversation now: say exactly "Thanks for calling Northside Plumbing." in the language of that greeting, then stop and listen to the caller.' })]);
    expect(greetingEvents[0]).toMatchObject({ step: "sent", trigger: "start", attempt: 1 });
  });

  it("opens with a returned-transfer apology instead of the business greeting", async () => {
    fakeTimers();
    const { socket } = setup({ setup: Promise.resolve({ agent: { generate: vi.fn() } as never, language: "French", returnedTransferOpening: true }) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)).toEqual([expect.objectContaining({
      type: "session.commentary.append",
      delegation_id: null,
      event_id: "greeting_1",
      content: "Start the conversation now in French: briefly apologize, say nobody was available to take the transfer right now, and offer to take a message, then stop and listen to the caller.",
    })]);
  });

  // On calls from October 3 to 8, GPT-Live acknowledged greeting commands it
  // never spoke. One it did follow was spoken within 4 seconds of the acknowledgment.
  it("sends the command again after each acknowledged one goes unspoken, up to three commands", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(4_000);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(4_499);
    expect(greetings(socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(greetings(socket).map((event) => event.event_id)).toEqual(["greeting_1", "greeting_2"]);
    expect(greetings(socket)[1]?.content).toBe(greetings(socket)[0]?.content);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_2" });
    await vi.advanceTimersByTimeAsync(4_500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_3" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(greetings(socket).map((event) => event.event_id)).toEqual(["greeting_1", "greeting_2", "greeting_3"]);
    expect(greetingEvents.map((event) => `${event.step}${event.attempt}${event.trigger ? ` ${event.trigger}` : ""}`)).toEqual(["sent1 start", "acknowledged1", "sent2 retry", "acknowledged2", "sent3 retry", "acknowledged3"]);
  });

  it("stops sending the command once the agent speaks", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(4_000);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(2_000);
    socket.emit("session.output_audio.delta", { delta: pcm(3_000), start_ms: 6_000, end_ms: 6_100 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(greetings(socket)).toHaveLength(1);
    expect(greetingEvents.at(-1)).toMatchObject({ step: "spoken", attempt: 1 });
  });

  it("stops sending the command once the caller speaks", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(4_000);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(3_000);
    socket.emit("session.input_transcript.delta", { delta: "Hello?", start_ms: 6_500, end_ms: 7_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  // OpenAI's guide: an acknowledgment stays pending while the session timeline
  // is stopped, as on a call whose audio never connected.
  it("doesn't send the command again when OpenAI never acknowledges it", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("doesn't send the command again once the call is ending", async () => {
    fakeTimers();
    const { socket, controller } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(4_000);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    void controller.wrapUp("duration_limit");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  // OpenAI reflects the caller's audio to the sideband. Its length against
  // the time since the attach shows whether audio flows during silence.
  it("reports the caller audio the sideband reflected, on each greeting step and on close", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket, closed } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    for (let tick = 0; tick < 40; tick += 1) {
      socket.emit("session.input_audio.append", { audio: pcm(20) });
      await vi.advanceTimersByTimeAsync(100);
    }
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    expect(greetingEvents.map((event) => event.step)).toEqual(["sent", "acknowledged"]);
    expect(greetingEvents[1]).toMatchObject({ inputAudioMs: 4_000 });
    socket.emit("session.input_audio.append", { audio: pcm(3_000) });
    socket.emit("session.input_audio.append", { audio: pcm(3_000) });
    socket.emit("session.input_audio.append", {});
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 5 } });
    expect(closed[0]?.inputAudio).toEqual({ chunks: 42, coveredMs: 4_200, loudMs: 200, payloadBytes: 42 * pcm(20).length });
  });

  it("doesn't take loud caller audio for the agent's greeting", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    socket.emit("session.input_audio.append", { audio: pcm(3_000) });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(greetingEvents.map((event) => event.step)).toEqual(["sent"]);
  });

  it("waits for session.started on a browser call, however slow the connection", async () => {
    fakeTimers();
    const { socket } = setup({ phone: false });
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(0);
    startSession(socket);
    socket.emit("session.input_audio.append", { audio: pcm(20) });
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)).toHaveLength(1);
  });

  // The request that creates a browser session starts it, before the
  // browser has OpenAI's answer to connect its audio.
  it("greets a browser caller once their audio reaches the session, so they hear the first words", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ phone: false, onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(greetings(socket)).toHaveLength(0);
    socket.emit("session.input_audio.append", { audio: pcm(20) });
    socket.emit("session.input_audio.append", { audio: pcm(20) });
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)).toHaveLength(1);
    expect(greetingEvents).toEqual([expect.objectContaining({ step: "sent", trigger: "start", inputAudioMs: 200 })]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("greets a browser caller 2.5 seconds after the session starts when none of their audio comes back", async () => {
    fakeTimers();
    const { socket } = setup({ phone: false });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(greetings(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("doesn't greet again when the browser caller's audio arrives after the 2.5-second fallback", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ phone: false, onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(greetings(socket)).toHaveLength(1);
    for (let tick = 0; tick < 10; tick += 1) {
      socket.emit("session.input_audio.append", { audio: pcm(20) });
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(greetings(socket)).toHaveLength(1);
    expect(greetingEvents.filter((event) => event.step === "sent")).toEqual([expect.objectContaining({ trigger: "start", attempt: 1 })]);
  });

  const greetingNotes = (socket: FakeSocket) => sentOfType(socket, "session.thinking.append").filter((event) => event.event_id === "caller_over_greeting");

  async function greetingHeard(greetingEvents: GreetingEvent[], said = "Thanks for") {
    const call = setup({ onGreeting: (event) => greetingEvents.push(event) });
    call.socket.socket.emit("open");
    startSession(call.socket);
    await vi.advanceTimersByTimeAsync(500);
    call.socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(500);
    call.socket.emit("session.output_transcript.delta", { delta: said, start_ms: 300, end_ms: 900 });
    return call;
  }

  it("lets GPT-Live answer a caller who talks over the greeting, without starting it over", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = await greetingHeard(greetingEvents);
    // The caller starts at 700 ms, before the greeting's words so far end.
    socket.emit("session.input_transcript.delta", { delta: "Hi, I need a plumber", start_ms: 700, end_ms: 1_400 });
    expect(greetingNotes(socket)).toEqual([expect.objectContaining({ delegation_id: null, content: expect.stringContaining("don't start the greeting over") })]);
    expect(greetingEvents.map((event) => event.step)).toEqual(["sent", "acknowledged", "spoken", "interrupted"]);
    socket.emit("session.input_transcript.delta", { delta: " for tomorrow.", start_ms: 1_400, end_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(greetingNotes(socket)).toHaveLength(1);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("reports a greeting that played out before the caller spoke, and leaves GPT-Live alone", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = await greetingHeard(greetingEvents, "Thanks for calling Northside Plumbing.");
    socket.emit("session.input_transcript.delta", { delta: "Hi, I need a plumber", start_ms: 1_200, end_ms: 1_900 });
    expect(greetingNotes(socket)).toHaveLength(0);
    expect(greetingEvents.at(-1)).toMatchObject({ step: "completed", attempt: 1 });
  });

  // French sets a "?" apart from its word, and the transcript may not.
  it("takes a French greeting heard in full as completed, though its transcript joins the question mark", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const greeting = defaultGreeting("Plomberie Nord", "fr");
    expect(greeting).toContain("aujourd'hui ?");
    const { socket } = setup({ setup: Promise.resolve({ agent: { generate: vi.fn() } as never, greeting }), onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    socket.emit("session.output_transcript.delta", { delta: greeting.replace(" ?", "?"), start_ms: 300, end_ms: 3_500 });
    socket.emit("session.input_transcript.delta", { delta: "Bonjour, j'ai une fuite.", start_ms: 3_800, end_ms: 4_600 });
    expect(greetingEvents.at(-1)).toMatchObject({ step: "completed", attempt: 1 });
    expect(greetingNotes(socket)).toHaveLength(0);
  });

  // In the eval, GPT-Live stopped at "Thank you for calling" when the caller
  // spoke, and their transcript started after its last word.
  it("takes a greeting the agent stopped partway through as cut short, though the caller's words start after it", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = await greetingHeard(greetingEvents);
    socket.emit("session.input_transcript.delta", { delta: "Hi, are you open on Saturday?", start_ms: 1_000, end_ms: 2_200 });
    expect(greetingNotes(socket)).toHaveLength(1);
    expect(greetingEvents.at(-1)).toMatchObject({ step: "interrupted" });
  });

  it("sends no note when the caller spoke before the greeting started", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.input_transcript.delta", { delta: "Hello?", start_ms: 200, end_ms: 600 });
    socket.emit("session.output_transcript.delta", { delta: "Hi, thanks for calling.", start_ms: 900, end_ms: 1_800 });
    socket.emit("session.input_transcript.delta", { delta: "Yes, hi.", start_ms: 1_500, end_ms: 2_000 });
    expect(greetingNotes(socket)).toHaveLength(0);
    expect(greetingEvents.map((event) => event.step)).toEqual(["sent", "spoken"]);
  });

  // The caller's voice reaches the sideband before their transcript does.
  it("holds a greeting retry while the caller is audibly speaking, and drops it once their words arrive", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    // The retry is due at 5,000 ms; the caller starts talking at 4,800 ms.
    await vi.advanceTimersByTimeAsync(4_300);
    socket.emit("session.input_audio.append", { audio: pcm(3_000) });
    await vi.advanceTimersByTimeAsync(500);
    expect(greetings(socket)).toHaveLength(1);
    socket.emit("session.input_transcript.delta", { delta: "Hello, is anyone there?", start_ms: 4_800, end_ms: 5_300 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("sends a held greeting retry once loud audio without words has passed", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(4_300);
    socket.emit("session.input_audio.append", { audio: pcm(3_000) });
    // 800 ms after the loud chunk, with no transcript, the retry goes out.
    await vi.advanceTimersByTimeAsync(799);
    expect(greetings(socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(greetings(socket)).toHaveLength(2);
  });

  it("doesn't send the greeting once the caller has spoken", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    socket.emit("session.input_transcript.delta", { delta: "Hello?", start_ms: 1_000, end_ms: 1_500 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(0);
  });

  it("doesn't retry a greeting OpenAI rejected", async () => {
    fakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(4_000);
    socket.emit("error", Object.assign(new Error("Session not ready"), { error: { type: "error", client_event_id: "greeting_1" } }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(1);
    expect(greetingEvents.map((event) => event.step)).toEqual(["sent", "failed"]);
  });

  it("waits for a business that is still loading before the greeting", async () => {
    fakeTimers();
    let resolveSetup!: (value: LiveCallSetup) => void;
    const { socket } = setup({ setup: new Promise((resolve) => { resolveSetup = resolve; }) });
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(greetings(socket)).toHaveLength(0);
    resolveSetup({ agent: { generate: vi.fn() } as never, greeting: "Bonjour, ici Plomberie Nord." });
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)[0]?.content).toContain('say exactly "Bonjour, ici Plomberie Nord."');
  });

  // GPT-Live is full duplex: the sideband reflects output audio for silence too.
  it("counts loud reflected audio or transcript words as speech, but not silence or an empty transcript", async () => {
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.emit("session.output_audio.delta", { delta: pcm(20), start_ms: 0, end_ms: 100 });
    socket.emit("session.output_transcript.delta", { delta: " ", start_ms: 0, end_ms: 100 });
    expect(greetingEvents).toHaveLength(0);
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling", start_ms: 300, end_ms: 900 });
    expect(greetingEvents.map((event) => event.step)).toEqual(["spoken"]);
  });
});

describe("LiveCallController delegation", () => {
  it("answers a delegation with the agent's result", async () => {
    const { socket, generate } = setup();
    delegate(socket, "item_1", "Are you open today?", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toContainEqual(expect.objectContaining({ delegation_id: "item_1", content: "We're open until 5.", event_id: "answer_item_1" })));
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining("Caller: Are you open today?") }));
    expect(generate.mock.calls[0]![0].prompt).toContain("Return the relevant facts, the request's current status, and the next step.");
  });

  // Each request runs on its own, so each unanswered one ended with a new message offer.
  it("tells the agent on every request not to offer a message the conversation already has", async () => {
    const { socket, generate } = setup();
    delegate(socket, "item_1", "Do you do allergy testing?", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    delegate(socket, "item_2", "Do you take my insurance?", 5_000);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    for (const [call] of generate.mock.calls) expect(call.prompt).toContain("When the conversation above already has an offer to take a message, the next step isn't another one, unless the caller asks to leave a message or to reach the team.");
  });

  // A caller who declined a message heard the offer again after each question
  // the agent couldn't answer. The agent's fields, not its words, decide.
  describe("message offers", () => {
    const fields = (overrides: Partial<LiveAnswer>): LiveAnswer => ({ answer: "The clinic doesn't have that information.", nextStep: "Would you like me to take a message for the team?", nextStepOffersMessage: true, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false, ...overrides });
    const structured = (overrides: Partial<LiveAnswer>) => ({ text: JSON.stringify(fields(overrides)), output: fields(overrides) as unknown, steps: [{ toolCalls: [], toolResults: [] }] as unknown[] });
    // The SDK has no output when the loop stopped on a step that called a tool; reading it throws.
    const withoutOutput = (reply: { text: string; steps: unknown[] }) => ({ ...reply, get output(): unknown { throw new Error("No output generated."); } });
    const answers = (socket: FakeSocket) => sentOfType(socket, "session.commentary.append").map((event) => event.content);

    async function run(replies: Array<{ text: string; output: unknown; steps: unknown[] } | Error>) {
      let index = 0;
      const { socket } = setup({ generate: async () => { const next = replies[index++]!; if (next instanceof Error) throw next; return next; } });
      for (const [position] of replies.entries()) {
        delegate(socket, `item_${position + 1}`, `Question ${position + 1}?`, 1_000 + position * 4_000);
        await vi.waitFor(() => expect(answers(socket)).toHaveLength(position + 1));
      }
      return answers(socket);
    }

    it("passes on the first offer", async () => {
      expect(await run([structured({})])).toEqual(["The clinic doesn't have that information. Would you like me to take a message for the team?"]);
    });

    it("leaves out a second offer after the caller declined the first", async () => {
      const spoken = await run([structured({}), structured({ answer: "The clinic doesn't list insurers.", callerDeclinedMessage: true })]);
      expect(spoken[1]).toBe(`The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`);
    });

    it("leaves out an offer once the caller declined one GPT-Live made itself", async () => {
      const spoken = await run([structured({ answer: "We're open until 5.", nextStep: "", nextStepOffersMessage: false, callerDeclinedMessage: true }), structured({ answer: "The clinic doesn't list insurers.", callerDeclinedMessage: true })]);
      expect(spoken[1]).toBe(`The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`);
    });

    it("passes on an offer when the caller asks to leave a message after declining one", async () => {
      const spoken = await run([structured({}), structured({ answer: "Sure.", nextStep: "What should the team know?", callerDeclinedMessage: true, callerAskedForTeam: true })]);
      expect(spoken[1]).toBe("Sure. What should the team know?");
    });

    // Every answer after an offer is checked for a repeat, so a question that
    // collects the message the caller accepted could have been dropped.
    it("asks for every detail of a message the caller accepted, then counts it once saved", async () => {
      const saved = { text: "", output: undefined, steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "takeMessage" }], toolResults: [{ toolCallId: "c1", toolName: "takeMessage", input: { message: "Asks whether the clinic does allergy testing" }, output: { ok: true } }] }] };
      const spoken = await run([
        structured({ answer: "The clinic doesn't list allergy testing." }),
        structured({ answer: "", nextStep: "What name and email should the team use to reply?", callerAskedForTeam: true, callerLeavingMessage: true }),
        structured({ answer: "Thanks.", nextStep: "Could you spell the email for me?", callerLeavingMessage: true }),
        structured({ answer: "", nextStep: "What would you like the message to say?", nextStepOffersMessage: false, callerLeavingMessage: true }),
        saved,
        structured({ answer: "The clinic doesn't list insurers." }),
      ]);
      expect(spoken).toEqual([
        "The clinic doesn't list allergy testing. Would you like me to take a message for the team?",
        "What name and email should the team use to reply?",
        "Thanks. Could you spell the email for me?",
        "What would you like the message to say?",
        `The message is saved for the team: "Asks whether the clinic does allergy testing". The team will follow up. ${MESSAGE_ALREADY_OFFERED}`,
        `The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`,
      ]);
    });

    describe("counts as the one offer", () => {
      // A direct tool answer, as the agent returns it when the loop stops on that tool.
      const toolAnswer = (toolName: string, output: Record<string, unknown>, input: Record<string, unknown> = {}) => ({ text: "", output: undefined, steps: [{ toolCalls: [{ toolCallId: "c1", toolName }], toolResults: [{ toolCallId: "c1", toolName, input, output }] }] });
      const offerAgain = structured({ answer: "The clinic doesn't list insurers." });
      const dropped = `The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`;

      it("a message takeMessage saved", async () => {
        const spoken = await run([toolAnswer("takeMessage", { ok: true }, { message: "Call back about billing" }), offerAgain]);
        expect(spoken).toEqual([`The message is saved for the team: "Call back about billing". The team will follow up. ${MESSAGE_ALREADY_OFFERED}`, dropped]);
      });

      it("not a message takeMessage failed to save", async () => {
        const spoken = await run([{ text: "I couldn't save that just now.", output: "I couldn't save that just now.", steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "takeMessage" }], toolResults: [{ toolCallId: "c1", toolName: "takeMessage", input: {}, output: { ok: false } }] }, { toolCalls: [], toolResults: [] }] }, offerAgain]);
        expect(spoken[1]).toBe("The clinic doesn't list insurers. Would you like me to take a message for the team?");
      });

      it("the offer GPT-Live makes after a failed request", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const spoken = await run([new Error("The model call failed."), offerAgain]);
        expect(spoken).toEqual(["The backend couldn't complete this request.", dropped]);
      });

      it("the offer GPT-Live makes after a failed transfer", async () => {
        fakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const { socket, controller, transfers } = setup({ refer: vi.fn().mockRejectedValue(new Error("Transfer not allowed")), generate: async () => offerAgain });
        controller.transferAfterAnnouncement("tel:+14165550199");
        await vi.advanceTimersByTimeAsync(4_400);
        expect(transfers).toEqual(["referring", "failed"]);
        delegate(socket, "item_1", "Do you take Blue Cross?", 6_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(answers(socket)).toEqual([dropped]);
      });
    });

    // The model wrote something the SDK couldn't read as the structured answer.
    describe("a reply that isn't the structured answer", () => {
      const unreadable = (text: string) => new NoObjectGeneratedError({ message: "No object generated: could not parse the response.", text, response: { id: "r1", timestamp: new Date(0), modelId: "test" }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as never, finishReason: "stop" });

      it("is spoken when it's plain sentences, with the note once a message was offered", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const spoken = await run([structured({}), unreadable("We're open until 5 on Friday.")]);
        expect(spoken[1]).toBe(`We're open until 5 on Friday. ${MESSAGE_ALREADY_OFFERED}`);
      });

      it("is read as the answer when it's the answer's JSON in a code fence, and keeps the guard", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const spoken = await run([structured({}), unreadable(`\`\`\`json\n${JSON.stringify(fields({ answer: "The clinic doesn't list insurers." }))}\n\`\`\``)]);
        expect(spoken[1]).toBe(`The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`);
      });

      it("answers with the failure when it's broken JSON", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const spoken = await run([unreadable('{"answer": "The clinic')]);
        expect(spoken).toEqual(["The backend couldn't complete this request."]);
      });
    });

    // GPT-Live keeps a superseded result as background and doesn't say it.
    describe("a superseded request", () => {
      async function supersede(first: { text: string; output: unknown; steps: unknown[] }) {
        let finishFirst!: () => void;
        const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
        let calls = 0;
        const { socket, delegations } = setup({ generate: async () => { calls += 1; if (calls === 1) { await firstDone; return first; } return structured({ answer: "The clinic doesn't list insurers." }); } });
        delegate(socket, "item_1", "Do you do allergy testing?", 1_000);
        await vi.waitFor(() => expect(calls).toBe(1));
        delegate(socket, "item_2", "Actually, do you take Blue Cross?", 3_000);
        finishFirst();
        await vi.waitFor(() => expect(delegations).toHaveLength(2));
        expect(delegations.map((timing) => timing.superseded)).toEqual([true, false]);
        return answers(socket);
      }

      it("makes no offer the caller heard, so the next answer can make one", async () => {
        expect(await supersede(structured({}))).toEqual(["The clinic doesn't list insurers. Would you like me to take a message for the team?"]);
      });

      it("still counts a message it saved", async () => {
        const saved = { text: "", output: undefined, steps: [{ toolCalls: [{ toolCallId: "c1", toolName: "takeMessage" }], toolResults: [{ toolCallId: "c1", toolName: "takeMessage", input: {}, output: { ok: true } }] }] };
        expect(await supersede(saved)).toEqual([`The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`]);
      });
    });

    // The transfer goes ahead anyway, so a caller who spoke again still hears
    // it, and the safety step before it.
    it("says a transfer that started, safety step first, even when the caller spoke again", async () => {
      const transfer = { toolCalls: [{ toolCallId: "t1", toolName: "transferCall" }], toolResults: [{ toolCallId: "t1", toolName: "transferCall", input: { callerRequested: false, urgent: true, safetyStep: "Leave the house now" }, output: { ok: true, transferring: true } }] };
      let finishFirst!: () => void;
      const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
      let calls = 0;
      const { socket, delegations } = setup({
        generate: async ({ onStepEnd }) => {
          calls += 1;
          if (calls > 1) return structured({ answer: "Someone will be with you shortly." });
          await firstDone;
          onStepEnd?.(transfer);
          return { text: "", output: undefined, steps: [transfer] };
        },
      });
      delegate(socket, "item_1", "I smell gas in the kitchen.", 1_000);
      await vi.waitFor(() => expect(calls).toBe(1));
      delegate(socket, "item_2", "Hello? Are you there?", 3_000);
      finishFirst();
      await vi.waitFor(() => expect(delegations).toHaveLength(2));
      expect(delegations.map((timing) => timing.superseded)).toEqual([false, false]);
      // GPT-Live hears the transfer once, then the newer request's answer.
      expect(answers(socket)).toHaveLength(2);
      expect(answers(socket)[0]).toBe("Safety step for the caller first: Leave the house now. The call is being transferred to a person at the business now.");
      expect(answers(socket)[1]).toMatch(/^Someone will be with you shortly\./);
      expect(sentOfType(socket, "session.thinking.append").filter((event) => event.delegation_id === "item_1")).toEqual([]);
    });

    // A blank answer fell back to the reply's raw text, the JSON, and GPT-Live read it out unguarded.
    it("speaks the next step of a blank answer, and still drops a repeated offer", async () => {
      const spoken = await run([structured({ answer: "" }), structured({ answer: " ", nextStep: "Can I pass this on to the team?" })]);
      expect(spoken[0]).toBe("Would you like me to take a message for the team?");
      expect(spoken[1]).toBe(`The backend couldn't complete this request. ${MESSAGE_ALREADY_OFFERED}`);
    });

    it("speaks the next step of a blank answer when the caller asks to leave a message", async () => {
      const spoken = await run([structured({}), structured({ answer: "", nextStep: "What would you like the team to know?", callerDeclinedMessage: true, callerAskedForTeam: true })]);
      expect(spoken[1]).toBe("What would you like the team to know?");
    });

    it("never hands GPT-Live the JSON of an answer with nothing to say", async () => {
      const { socket, delegations } = setup({ generate: async () => structured({ answer: "", nextStep: "" }) });
      delegate(socket, "item_1", "Hello?", 1_000);
      await vi.waitFor(() => expect(delegations).toHaveLength(1));
      expect(delegations[0]).toMatchObject({ failed: true, answer: "The backend couldn't complete this request." });
    });

    it("reads the answer from the JSON text when the SDK has no output, and keeps the guard", async () => {
      const spoken = await run([structured({}), withoutOutput(structured({ answer: "The clinic doesn't list insurers.", callerDeclinedMessage: true }))]);
      expect(spoken[1]).toBe(`The clinic doesn't list insurers. ${MESSAGE_ALREADY_OFFERED}`);
    });

    it("answers with the failure, not the text, when the SDK has no output and the text is JSON of something else", async () => {
      const { socket, delegations } = setup({ generate: async () => withoutOutput({ text: '{"answer": "We\'re open until 5."}', steps: [{ toolCalls: [], toolResults: [] }] }) });
      delegate(socket, "item_1", "Are you open today?", 1_000);
      await vi.waitFor(() => expect(delegations).toHaveLength(1));
      expect(delegations[0]).toMatchObject({ failed: true, answer: "The backend couldn't complete this request." });
    });
  });

  it("keeps an answer inside the 500-token append limit in any script", async () => {
    const { socket } = setup({ generate: async () => reply("キャンセルポリシーでは料金と期限を説明します。".repeat(80)) });
    delegate(socket, "item_1", "キャンセルについて教えてください", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    expect(countKnowledgeTokens(sentOfType(socket, "session.commentary.append")[0]!.content)).toBeLessThanOrEqual(480);
  });

  it("sends a short failure when OpenAI rejects an answer, and doesn't retry the failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { socket } = setup();
    delegate(socket, "item_1", "Are you open today?", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    socket.emit("error", Object.assign(new Error("Content too long"), { error: { type: "invalid_request_error", client_event_id: "answer_item_1" } }));
    expect(sentOfType(socket, "session.commentary.append").at(-1)).toMatchObject({ delegation_id: "item_1", content: "The backend couldn't complete this request.", event_id: "answer_item_1_fallback" });
    socket.emit("error", Object.assign(new Error("Content too long"), { error: { type: "invalid_request_error", client_event_id: "answer_item_1_fallback" } }));
    expect(sentOfType(socket, "session.commentary.append")).toHaveLength(2);
  });

  it("marks an empty reply as failed and answers with the failure", async () => {
    const { socket, delegations } = setup({ generate: async () => reply("  ") });
    delegate(socket, "item_1", "Hello?", 1_000);
    await vi.waitFor(() => expect(delegations).toHaveLength(1));
    expect(delegations[0]).toMatchObject({ failed: true, answer: "The backend couldn't complete this request." });
  });

  it("runs requests in order, and keeps a superseded result out of the spoken answer", async () => {
    let finishFirst!: () => void;
    const first = new Promise<void>((resolve) => { finishFirst = resolve; });
    const prompts: string[] = [];
    const { socket, delegations } = setup({
      generate: async ({ prompt }) => {
        prompts.push(prompt);
        if (prompts.length === 1) {
          await first;
          return reply("Friday at 2 PM is open.");
        }
        return reply("Thursday at 2 PM is open.");
      },
    });
    delegate(socket, "item_1", "Is Friday at 2 open?", 1_000);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    delegate(socket, "item_2", "Actually, make that Thursday.", 3_000);
    await new Promise((resolve) => setTimeout(resolve, 350));
    // The newer request waits for the older one.
    expect(prompts).toHaveLength(1);
    finishFirst();
    await vi.waitFor(() => expect(delegations).toHaveLength(2));

    expect(sentOfType(socket, "session.thinking.append")).toContainEqual(expect.objectContaining({ delegation_id: "item_1", content: expect.stringContaining("Friday at 2 PM is open.") }));
    expect(sentOfType(socket, "session.commentary.append").map((event) => event.delegation_id)).toEqual(["item_2"]);
    expect(prompts[1]).toContain("Results of earlier requests the caller hasn't heard");
    expect(delegations.map((timing) => timing.superseded)).toEqual([true, false]);
  });

  it("abandons a request after 30 seconds, so later requests aren't held up", async () => {
    fakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const { socket, delegations } = setup({ generate: async () => { calls += 1; if (calls === 1) await new Promise(() => undefined); return reply("We're open until 5."); } });
    delegate(socket, "item_1", "Can you check that?", 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    delegate(socket, "item_2", "Are you open today?", 3_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(delegations.map((timing) => [timing.delegationId, timing.failed])).toEqual([["item_1", true], ["item_2", false]]);
    expect(sentOfType(socket, "session.commentary.append").map((event) => event.content)).toContain("We're open until 5.");
  });

  it("tells the next request about a booking made before the request failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const prompts: string[] = [];
    const { socket, delegations } = setup({
      generate: async ({ prompt, onStepEnd }) => {
        prompts.push(prompt);
        if (prompts.length > 1) return reply("Your appointment is at 2 PM.");
        onStepEnd?.({ toolCalls: [{ toolCallId: "c1", toolName: "bookAppointment" }], toolResults: [{ toolCallId: "c1", toolName: "bookAppointment", input: {}, output: { ok: true, appointmentId: "appt_1", startsAt: "2026-10-09T18:00:00Z" } }] });
        throw new Error("The model call failed.");
      },
    });
    delegate(socket, "item_1", "Book me at 2.", 1_000);
    await vi.waitFor(() => expect(delegations).toHaveLength(1));
    expect(delegations[0]).toMatchObject({ failed: true });
    delegate(socket, "item_2", "Did that go through?", 3_000);
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toContain("Actions already taken in this call");
    expect(prompts[1]).toContain("- bookAppointment: {\"ok\":true,\"appointmentId\":\"appt_1\"");
  });

  it("tells the caller a slow answer is still coming", async () => {
    fakeTimers();
    let finish!: () => void;
    const { socket } = setup({ generate: async () => { await new Promise<void>((resolve) => { finish = resolve; }); return reply("Booked."); } });
    delegate(socket, "item_1", "Book me in.", 1_000);
    await vi.advanceTimersByTimeAsync(4_400);
    expect(sentOfType(socket, "session.commentary.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", event_id: "working_item_1" })]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOfType(socket, "session.commentary.append").at(-1)).toMatchObject({ content: "Booked." });
  });

  it("reports quiet progress after a step that needs another one", async () => {
    const { socket } = setup({
      generate: async ({ onStepEnd }) => {
        onStepEnd?.({ toolCalls: [{ toolCallId: "c1", toolName: "findAvailability" }], toolResults: [{ toolCallId: "c1", toolName: "findAvailability", input: {}, output: { ok: true, openings: [] } }] });
        return reply("Thursday at 2 is open.");
      },
    });
    delegate(socket, "item_1", "Anything Thursday?", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    expect(sentOfType(socket, "session.thinking.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "Progress on the caller's request: looked up open times. Nothing has been booked, changed or saved yet." })]);
  });

  it("doesn't count a saved answer about texts as booking anything", async () => {
    const { socket } = setup({
      generate: async ({ onStepEnd }) => {
        onStepEnd?.({ toolCalls: [{ toolCallId: "c1", toolName: "recordTextPreference" }, { toolCallId: "c2", toolName: "bookAppointment" }], toolResults: [{ toolCallId: "c1", toolName: "recordTextPreference", input: {}, output: { ok: true } }, { toolCallId: "c2", toolName: "bookAppointment", input: {}, output: { ok: false, reason: "taken" } }] });
        return reply("That time was just taken. Is 3 okay?");
      },
    });
    delegate(socket, "item_1", "Book 2 o'clock, and no texts.", 1_000);
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    expect(sentOfType(socket, "session.thinking.append").at(-1)?.content).toContain("Nothing has been booked, changed or saved yet.");
  });

  it("shows the next request only the caller's latest answer about texts", async () => {
    const answer = (value: string) => ({ toolCallId: value, toolName: "recordTextPreference", input: { answer: value }, output: { ok: true, smsConsentOnFile: value } });
    const prompts: string[] = [];
    let call = 0;
    const { socket } = setup({
      generate: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        call += 1;
        const step = call === 1 ? answer("subscribed") : answer("declined");
        return { text: "Saved.", steps: [{ toolCalls: [{ toolCallId: step.toolCallId, toolName: step.toolName }], toolResults: [step] }] } as never;
      },
    });
    for (const [index, text] of ["Yes, text me.", "Actually, no texts.", "Anything else?"].entries()) {
      delegate(socket, `item_${index + 1}`, text, 1_000 + index * 3_000);
      await vi.waitFor(() => expect(prompts).toHaveLength(index + 1));
      await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(index + 1));
    }
    expect(prompts[2]!.match(/- recordTextPreference:/g)).toHaveLength(1);
    expect(prompts[2]).toContain("declined");
  });
});

describe("LiveCallController attach", () => {
  // OpenAI's edge sometimes answers the attach with a 504 while the session is fine.
  it("retries an attach that fails before the session sends anything", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { socket } = setup();
    expect(socket.options.reconnect).toMatchObject({ maxRetries: 3, initialDelay: 250, maxDelay: 1_000 });
    expect(retryAttach(socket)).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[live] live_1 sideband attach failed with close code 1006, retry 1 of 3");
  });

  // A new connection replays the last 3 seconds, which could repeat a request.
  it("doesn't retry once the session has sent an event", () => {
    const { socket } = setup();
    socket.emit("event", { type: "session.started" });
    expect(retryAttach(socket)).toEqual({ abort: true });
  });

  it("starts the late-attach greeting fallback when a retried attach opens", async () => {
    fakeTimers();
    const { socket } = setup();
    await vi.advanceTimersByTimeAsync(2_000);
    socket.emit("reconnected");
    await vi.advanceTimersByTimeAsync(3_499);
    expect(greetings(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("greets once when a retried attach reports its reconnect after session.started", async () => {
    fakeTimers();
    const { socket } = setup();
    startSession(socket);
    socket.emit("reconnected");
    await vi.advanceTimersByTimeAsync(0);
    expect(greetings(socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(greetings(socket)).toHaveLength(1);
  });
});

describe("LiveCallController ending", () => {
  it("hangs up only after the goodbye has played out", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ generate: async () => { holder.controller!.end("spam"); return reply("The call is ending."); } });
    holder.controller = controller;
    // The caller's words place the session timeline: 1,000 ms in, now.
    delegate(socket, "item_1", "That's all, bye.", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1);
    // The goodbye runs to 4,000 ms on the timeline: 3 seconds from now.
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling, goodbye!", start_ms: 1_500, end_ms: 4_000 });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("keeps the sideband open after a hang-up until session.closed brings the final usage", () => {
    const { socket, controller, closed, hangup } = setup();
    controller.endSession();
    expect(hangup).toHaveBeenCalledWith("live_1");
    expect(socket.closed).toBe(false);
    expect(closed).toHaveLength(0);
    socket.emit("session.closed", { reason: "close_requested", usage: { seconds: 42 } });
    expect(closed).toEqual([expect.objectContaining({ billedSeconds: 42, usageConfirmed: true, closeReason: "close_requested" })]);
    expect(socket.closed).toBe(true);
  });

  it("ends a browser call with session.close, not the SIP hangup", () => {
    const { socket, controller, hangup } = setup({ phone: false });
    controller.endSession();
    expect(socket.sent).toContainEqual({ type: "session.close" });
    expect(hangup).not.toHaveBeenCalled();
  });

  it("reports the latest usage as unconfirmed when session.closed never arrives", async () => {
    fakeTimers();
    const { socket, controller, closed } = setup();
    socket.emit("session.usage.updated", { usage: { seconds: 12 } });
    socket.emit("session.usage.updated", { usage: { seconds: 15 } });
    controller.endSession();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(closed).toEqual([expect.objectContaining({ billedSeconds: 15, usageConfirmed: false, closeReason: "finalize_timeout" })]);
  });

  it("hangs up a phone call when the sideband drops mid-call", () => {
    const { socket, closed, hangup } = setup();
    socket.emit("session.usage.updated", { usage: { seconds: 30 } });
    socket.emit("close");
    expect(hangup).toHaveBeenCalledWith("live_1");
    expect(closed).toEqual([expect.objectContaining({ closeReason: "sideband_closed", billedSeconds: 30, usageConfirmed: false })]);
  });

  it("closes a browser call over a new sideband when its sideband drops", () => {
    const { socket, hangup } = setup({ phone: false });
    socket.emit("close");
    expect(hangup).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.sent).toEqual([{ type: "session.close" }]);
  });

  it("detaches without hanging up or saving the turn in progress, for a worker that lost the call", () => {
    const { socket, controller, closed, hangup, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling.", end_ms: 500 });
    socket.emit("session.input_transcript.delta", { delta: "I'd like to book", end_ms: 1_000 });
    controller.detach();
    expect(hangup).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(socket.closed).toBe(true);
    expect(closed).toEqual([expect.objectContaining({ closeReason: "detached", usageConfirmed: false })]);
    // The new owner saves the transcript from here.
    expect(turns).toEqual([{ sequence: 1, speaker: "assistant", text: "Thanks for calling.", startedAt: expect.any(Date), endedAt: expect.any(Date), interrupted: false }]);
  });

  it("times a re-attach's wait for the first event from when the connection opens, and leaves the hangup to the worker", async () => {
    fakeTimers();
    const { socket, closed, hangup } = setup({ firstEventTimeoutMs: 5_000 });
    // Connecting takes a while: that isn't silence.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closed).toHaveLength(0);
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(closed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toEqual([expect.objectContaining({ closeReason: "no_session_events" })]);
    expect(hangup).not.toHaveBeenCalled();
  });

  it("leaves a re-attached session alone when the sideband never connects", () => {
    const { socket, closed, hangup } = setup({ firstEventTimeoutMs: 5_000 });
    socket.emit("close");
    expect(closed).toEqual([expect.objectContaining({ closeReason: "sideband_closed" })]);
    expect(hangup).not.toHaveBeenCalled();
  });

  it("leaves an already closed session alone", () => {
    const { socket, hangup } = setup();
    socket.emit("session.closed", { reason: "remote_hangup" });
    socket.emit("close");
    expect(hangup).not.toHaveBeenCalled();
  });
});

describe("LiveCallController ending when the caller is done", () => {
  type Reason = "caller_finished" | "spam" | "abuse";
  // The step the agent takes to end the call. endCall answers directly, so it's the last step.
  const endCallStep = (reason: Reason) => ({ toolCalls: [{ toolCallId: "end_1", toolName: "endCall" }], toolResults: [{ toolCallId: "end_1", toolName: "endCall", input: { reason }, output: { ok: true } }] });
  // An agent that ends the call the way the worker's endCall does: a caller
  // who is done can still say more, and spam ends whatever the caller says.
  const endingAgent = (holder: { controller?: LiveCallController }, reason: Reason): Generate => async ({ onStepEnd }) => {
    holder.controller!.end(reason);
    const step = endCallStep(reason);
    onStepEnd?.(step);
    return { text: "", steps: [step] };
  };
  const ended = (socket: FakeSocket, hangup: ReturnType<typeof vi.fn>) => hangup.mock.calls.length > 0 || socket.sent.some((event) => event.type === "session.close");
  // The reason the call is recorded with once the session closes: caller_hung_up
  // means the caller kept the call going, so the agent's end was dropped.
  const endOnClose = (socket: FakeSocket, closed: LiveCallSummary[]) => {
    socket.emit("session.closed", { reason: "remote_hangup" });
    return closed.at(-1)!.end;
  };
  // The caller's words end now, 1,000 ms into the session, and GPT-Live hands
  // the call over. Once it hears the call is ending, it says goodbye, which
  // finishes playing 1.5 seconds from now.
  async function sayGoodbye(socket: FakeSocket) {
    delegate(socket, "item_1", "No, that's all. Thanks!", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit("session.output_transcript.delta", { delta: "You're welcome. Goodbye!", start_ms: 1_100, end_ms: 2_500 });
  }

  it("tells GPT-Live the call is ending, so it says its goodbye then", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, delegations } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    delegate(socket, "item_1", "No, that's all. Thanks!", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOfType(socket, "session.commentary.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The call is ending.", event_id: "answer_item_1" })]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([]);
    expect(delegations[0]).toMatchObject({ endedCall: true, directAnswer: true, tools: ["endCall"] });
  });

  // A pause before the goodbye starts isn't the end of the call.
  it("waits for the goodbye GPT-Live says after the result, then hangs up 2 seconds after it played", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    delegate(socket, "item_1", "No, that's all. Thanks!", 1_000);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(hangup).not.toHaveBeenCalled();
    // The goodbye starts 2.5 seconds after the result and plays until 4 seconds from the start.
    socket.emit("session.output_transcript.delta", { delta: "Goodbye!", start_ms: 3_500, end_ms: 5_000 });
    await vi.advanceTimersByTimeAsync(3_300);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("hangs up 4 seconds after the result when GPT-Live says nothing", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    delegate(socket, "item_1", "No, that's all. Thanks!", 1_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it.each([{ phone: true, ends: "SIP hangup" }, { phone: false, ends: "session.close" }])("ends the call with a $ends 2 seconds after the goodbye has played", async ({ phone }) => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ phone, generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    await sayGoodbye(socket);
    // The goodbye finished playing at 1.5 seconds.
    await vi.advanceTimersByTimeAsync(3_300);
    expect(ended(socket, hangup)).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    if (phone) expect(hangup).toHaveBeenCalledWith("live_1");
    else expect(socket.sent).toContainEqual({ type: "session.close" });
  });

  it("carries on when the caller speaks before the hangup, and ends the call after their next goodbye", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, generate, hangup, closed } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(2_000);
    socket.emit("session.input_transcript.delta", { delta: "Oh wait, one more thing.", start_ms: 2_600, end_ms: 3_000 });
    socket.emit("session.output_transcript.delta", { delta: "Sure, what is it?", start_ms: 3_200, end_ms: 4_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    // The caller is done again 33 seconds into the session.
    delegate(socket, "item_2", "Never mind, that's everything. Bye.", 33_000);
    socket.emit("session.output_transcript.delta", { delta: "Goodbye!", start_ms: 33_000, end_ms: 34_000 });
    await vi.advanceTimersByTimeAsync(2_700);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(hangup).toHaveBeenCalledWith("live_1");
    expect(endOnClose(socket, closed)).toBe("caller_finished");
    // The next request may end the call again, so it doesn't hear that the first one did.
    expect(generate.mock.calls[1]![0].prompt).not.toMatch(/The call is ending|endCall/);
  });

  // GPT-Live can answer a goodbye itself and never hand the call over.
  describe("a goodbye GPT-Live doesn't hand over", () => {
    function missedGoodbye(socket: FakeSocket, reply = "Au revoir !") {
      socket.emit("session.input_transcript.delta", { delta: "Je m'en vais. Bye bye.", start_ms: 1_000, end_ms: 1_800 });
      socket.emit("session.output_transcript.delta", { delta: reply, start_ms: 2_000, end_ms: 2_500 });
    }

    it("asks once both sides are quiet, and hangs up when the caller is leaving", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket, hangup, closed } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket);
      await vi.advanceTimersByTimeAsync(1_400);
      expect(callerLeaving).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(callerLeaving).toHaveBeenCalledOnce();
      expect(callerLeaving.mock.calls[0]![0]).toContain("Caller: Je m'en vais. Bye bye.\nReceptionist: Au revoir !");
      // The hangup waits 3.5 seconds from the end of the reply.
      await vi.advanceTimersByTimeAsync(1_600);
      expect(hangup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_800);
      expect(hangup).toHaveBeenCalledWith("live_1");
      expect(endOnClose(socket, closed)).toBe("caller_finished");
    });

    it("asks about a Vietnamese goodbye, whose syllables are written apart", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket, "Cảm ơn quý khách đã gọi. Chúc quý khách một ngày tốt lành.");
      await vi.advanceTimersByTimeAsync(1_600);
      expect(callerLeaving).toHaveBeenCalledOnce();
    });

    it("leaves a longer reply alone", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket, "We're open Monday to Friday from nine to five, and on Saturday mornings too.");
      await vi.advanceTimersByTimeAsync(1_600);
      expect(callerLeaving).not.toHaveBeenCalled();
    });

    it("keeps the call going when the caller isn't leaving, and asks about each turn once", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => false);
      const { socket, hangup } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket, "Okay.");
      await vi.advanceTimersByTimeAsync(1_600);
      socket.emit("session.output_transcript.delta", { delta: " Sure.", start_ms: 3_000, end_ms: 3_300 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callerLeaving).toHaveBeenCalledOnce();
      expect(hangup).not.toHaveBeenCalled();
    });

    it("asks when the caller's last words land after the reply", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket, hangup, closed } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      socket.emit("session.input_transcript.delta", { delta: "Nope, that's it", start_ms: 1_000, end_ms: 1_800 });
      socket.emit("session.output_transcript.delta", { delta: "You're welcome.", start_ms: 2_200, end_ms: 3_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      // Said at 2.0 seconds, before the reply ended, and transcribed after it.
      socket.emit("session.input_transcript.delta", { delta: ". Thanks", start_ms: 2_000, end_ms: 2_400 });
      await vi.advanceTimersByTimeAsync(1_400);
      expect(callerLeaving).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(callerLeaving).toHaveBeenCalledOnce();
      expect(callerLeaving.mock.calls[0]![0]).toContain("Caller: Nope, that's it\nReceptionist: You're welcome.\nCaller: . Thanks");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(hangup).toHaveBeenCalledWith("live_1");
      expect(endOnClose(socket, closed)).toBe("caller_finished");
    });

    it("asks again when its timer fires just before the caller's quiet period ends", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      // The clock reads ahead of the timer's start, as when Node starts a timer from its cached loop time.
      const clock = performance.now.bind(performance);
      const ahead = vi.spyOn(performance, "now").mockImplementation(() => clock() + 5);
      missedGoodbye(socket);
      ahead.mockRestore();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(callerLeaving).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5);
      expect(callerLeaving).toHaveBeenCalledOnce();
    });

    it("holds the hangup while the caller's audio is loud, before their transcript arrives", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket, hangup } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket);
      await vi.advanceTimersByTimeAsync(3_000);
      socket.emit("session.input_audio.append", { audio: pcm(3_000) });
      await vi.advanceTimersByTimeAsync(3_400);
      expect(hangup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(400);
      expect(hangup).toHaveBeenCalledWith("live_1");
    });

    it("hangs up despite a noisy line once the longest wait passes", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket, hangup } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket);
      for (let second = 0; second < 19; second += 1) {
        socket.emit("session.input_audio.append", { audio: pcm(3_000) });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(hangup).not.toHaveBeenCalled();
      socket.emit("session.input_audio.append", { audio: pcm(3_000) });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(hangup).toHaveBeenCalledWith("live_1");
    });

    it("doesn't ask about words the caller said after the reply", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket);
      await vi.advanceTimersByTimeAsync(500);
      socket.emit("session.input_transcript.delta", { delta: "Thanks, one more thing", start_ms: 3_000, end_ms: 3_400 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callerLeaving).not.toHaveBeenCalled();
    });

    it.each([
      ["a question", "Would you like to book a time?"],
      ["a long reply", "We can answer calls when you're busy, take reservations and pass along special instructions to your staff."],
    ])("doesn't ask after %s", async (_name, reply) => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket, reply);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callerLeaving).not.toHaveBeenCalled();
    });

    it("doesn't ask while a request is running", async () => {
      fakeTimers();
      const callerLeaving = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
      const { socket } = setup({ callerLeaving, generate: () => new Promise(() => undefined) });
      await vi.advanceTimersByTimeAsync(0);
      delegate(socket, "item_1", "Are you open on Saturday?", 1_800);
      socket.emit("session.output_transcript.delta", { delta: "One moment.", start_ms: 2_000, end_ms: 2_500 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(callerLeaving).not.toHaveBeenCalled();
    });

    it("drops the hangup when the caller speaks during the check", async () => {
      fakeTimers();
      let answer!: (leaving: boolean) => void;
      const callerLeaving = vi.fn((_conversation: string, _abortSignal: AbortSignal) => new Promise<boolean>((resolve) => { answer = resolve; }));
      const { socket, hangup } = setup({ callerLeaving });
      await vi.advanceTimersByTimeAsync(0);
      missedGoodbye(socket);
      await vi.advanceTimersByTimeAsync(1_600);
      socket.emit("session.input_transcript.delta", { delta: "Oh wait, one more thing.", start_ms: 4_000, end_ms: 4_500 });
      answer(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(hangup).not.toHaveBeenCalled();
    });
  });

  // Once GPT-Live's goodbye has played, 2 seconds in, the caller answers with
  // their own. GPT-Live's reply plays until 2.4 seconds in.
  async function callerSaysBye(socket: FakeSocket) {
    await vi.advanceTimersByTimeAsync(2_000);
    socket.emit("session.input_transcript.delta", { delta: "Bye!", start_ms: 2_600, end_ms: 2_900 });
    socket.emit("session.output_transcript.delta", { delta: "Goodbye.", start_ms: 3_000, end_ms: 3_400 });
  }

  it("asks whether a caller who spoke after the goodbye is only saying goodbye, and ends the call when they are", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const callerDone = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => true);
    const { socket, controller, hangup, closed } = setup({ generate: endingAgent(holder, "caller_finished"), callerDone });
    holder.controller = controller;
    await sayGoodbye(socket);
    await callerSaysBye(socket);
    // The check runs once the caller has paused for 0.8 seconds.
    await vi.advanceTimersByTimeAsync(600);
    expect(callerDone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(callerDone).toHaveBeenCalledOnce();
    expect(callerDone.mock.calls[0]![0]).toContain("Receptionist: You're welcome. Goodbye!\nCaller: Bye!");
    // GPT-Live's reply finished at 2.4 seconds, so the call ends 2 seconds later.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
    expect(endOnClose(socket, closed)).toBe("caller_finished");
  });

  it.each([{ outcome: "says the caller wants more", callerDone: async () => false }, { outcome: "fails", callerDone: async () => { throw new Error("timeout"); } }])("carries on when the check $outcome", async ({ callerDone }) => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup, closed } = setup({ generate: endingAgent(holder, "caller_finished"), callerDone });
    holder.controller = controller;
    await sayGoodbye(socket);
    await callerSaysBye(socket);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    expect(endOnClose(socket, closed)).toBe("caller_hung_up");
  });

  it("checks the caller's newest words when they keep talking during the check", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const answers: Array<(done: boolean) => void> = [];
    const callerDone = vi.fn((_conversation: string, _abortSignal: AbortSignal) => new Promise<boolean>((resolve) => { answers.push(resolve); }));
    const { socket, controller, hangup, closed } = setup({ generate: endingAgent(holder, "caller_finished"), callerDone });
    holder.controller = controller;
    await sayGoodbye(socket);
    await callerSaysBye(socket);
    await vi.advanceTimersByTimeAsync(1_000);
    socket.emit("session.input_transcript.delta", { delta: "Oh wait, one more thing.", start_ms: 3_500, end_ms: 3_900 });
    answers[0]!(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callerDone).toHaveBeenCalledTimes(2);
    expect(callerDone.mock.calls[1]![0]).toContain("Caller: Oh wait, one more thing.");
    answers[1]!(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    expect(endOnClose(socket, closed)).toBe("caller_hung_up");
  });

  // The caller's words reached GPT-Live first, so it replies to them; the check decides whether the call ends.
  it("sends a silent note instead of the call-ending result when the caller spoke while the agent ended the call", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const ending = endingAgent(holder, "caller_finished");
    const { socket, controller, hangup } = setup({ generate: async (options) => { const result = await ending(options); await new Promise((resolve) => setTimeout(resolve, 1_000)); return result; }, callerDone: async () => true });
    holder.controller = controller;
    delegate(socket, "item_1", "No, that's everything.", 1_000);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.input_transcript.delta", { delta: "Bye!", start_ms: 1_200, end_ms: 1_450 });
    socket.emit("session.output_transcript.delta", { delta: "Goodbye!", start_ms: 1_500, end_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(600);
    expect(sentOfType(socket, "session.commentary.append")).toEqual([]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The caller spoke again before the call ended, so reply to what they said." })]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("carries on when GPT-Live hands over another request before the hangup", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const ending = endingAgent(holder, "caller_finished");
    let calls = 0;
    const { socket, controller, hangup, closed } = setup({ generate: async (options) => (++calls === 1 ? ending(options) : reply("We're open until 5.")) });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(1_000);
    socket.emit("session.delegation.created", { delegation: { id: "item_2" }, offset_ms: 1_900 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    expect(sentOfType(socket, "session.commentary.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The call is ending." }), expect.objectContaining({ delegation_id: "item_2", content: "We're open until 5." })]);
    expect(endOnClose(socket, closed)).toBe("caller_hung_up");
  });

  it("doesn't start the hangup or ask for a goodbye when the caller spoke again before the agent ended the call", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    let finish!: () => void;
    const ending = endingAgent(holder, "caller_finished");
    const { socket, controller, hangup, closed } = setup({ generate: async (options) => { await new Promise<void>((resolve) => { finish = resolve; }); return ending(options); } });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.input_transcript.delta", { delta: "Actually, wait.", start_ms: 1_200, end_ms: 1_500 });
    finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    expect(sentOfType(socket, "session.commentary.append")).toEqual([]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The caller spoke again before the call ended, so reply to what they said." })]);
    expect(endOnClose(socket, closed)).toBe("caller_hung_up");
  });

  // On staging, the transcriber split "Great, thank you so much. Have a good day, bye bye."
  // GPT-Live handed the call over mid-sentence, and the rest came in before endCall ran.
  it.each([
    { outcome: "hangs up when they only said goodbye", words: " much. Have a good day. Bye-bye.", done: true },
    { outcome: "carries on when they want more", words: " much. Oh, one more thing.", done: false },
  ])("checks what the caller said while the agent was ending the call, and $outcome", async ({ words, done }) => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const callerDone = vi.fn(async (_conversation: string, _abortSignal: AbortSignal) => done);
    let finish!: () => void;
    const ending = endingAgent(holder, "caller_finished");
    const { socket, controller, hangup, closed } = setup({ generate: async (options) => { await new Promise<void>((resolve) => { finish = resolve; }); return ending(options); }, callerDone });
    holder.controller = controller;
    delegate(socket, "item_1", "Great. Thank you so", 1_000);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.input_transcript.delta", { delta: words, start_ms: 1_200, end_ms: 2_400 });
    finish();
    socket.emit("session.output_transcript.delta", { delta: "You too! Take care!", start_ms: 2_600, end_ms: 3_400 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callerDone).toHaveBeenCalledOnce();
    expect(callerDone.mock.calls[0]![0]).toContain(words.trim());
    expect(hangup).toHaveBeenCalledTimes(done ? 1 : 0);
    expect(endOnClose(socket, closed)).toBe(done ? "caller_finished" : "caller_hung_up");
  });

  // GPT-Live replies to what the caller said, and hands the call over again when they're done.
  it("tells GPT-Live the call goes on when the caller speaks while the agent is ending it", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const ending = endingAgent(holder, "caller_finished");
    const { socket, controller, hangup, closed } = setup({ generate: async (options) => { const result = await ending(options); await new Promise((resolve) => setTimeout(resolve, 1_000)); return result; } });
    holder.controller = controller;
    delegate(socket, "item_1", "No, that's everything.", 1_000);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.input_transcript.delta", { delta: "Goodbye!", start_ms: 1_600, end_ms: 1_900 });
    await vi.advanceTimersByTimeAsync(600);
    expect(sentOfType(socket, "session.commentary.append")).toEqual([]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The caller spoke again before the call ended, so reply to what they said." })]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hangup).not.toHaveBeenCalled();
    expect(endOnClose(socket, closed)).toBe("caller_hung_up");
  });

  it("stops waiting for quiet 20 seconds after the call was ended", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    await sayGoodbye(socket);
    // GPT-Live keeps talking, always 1.5 seconds ahead of playback.
    for (let at = 1_000; at < 20_000; at += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hangup).not.toHaveBeenCalled();
      socket.emit("session.output_transcript.delta", { delta: " And one more thing about parking.", start_ms: 1_000 + at, end_ms: 2_500 + at });
    }
    await vi.advanceTimersByTimeAsync(1_200);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("sends no update while the agent finishes a slow request that ended the call, then says the call is ending", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const ending = endingAgent(holder, "caller_finished");
    const { socket, controller } = setup({ generate: async (options) => { const result = await ending(options); await new Promise((resolve) => setTimeout(resolve, 6_000)); return result; } });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sentOfType(socket, "session.commentary.append").map((event) => event.event_id)).toEqual(["answer_item_1"]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([]);
  });

  it.each(["spam", "abuse"] as const)("ends a call the agent took for %s whatever the caller says", async (reason) => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup } = setup({ generate: endingAgent(holder, reason) });
    holder.controller = controller;
    delegate(socket, "item_1", "This is your final notice about your car's warranty.", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOfType(socket, "session.commentary.append")).toEqual([expect.objectContaining({ delegation_id: "item_1", content: "The call is ending." })]);
    expect(sentOfType(socket, "session.thinking.append")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    socket.emit("session.input_transcript.delta", { delta: "Don't hang up on me!", start_ms: 1_800, end_ms: 2_000 });
    // GPT-Live says nothing after the result, so the call ends 4 seconds after the agent ended it.
    await vi.advanceTimersByTimeAsync(3_100);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("leaves the call to a wrap-up that starts before the hangup, and keeps the caller_finished end", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, hangup, closed } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(1_000);
    void controller.wrapUp("service_restart");
    expect(sentOfType(socket, "session.commentary.append").filter((event) => event.event_id === "wrap_up_service_restart")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(hangup).toHaveBeenCalledOnce();
    expect(endOnClose(socket, closed)).toBe("caller_finished");
  });

  // The first reason the call was ended for stands. On a deploy, the caller
  // who says goodbye during the wrap-up mustn't turn it into caller_finished.
  it("keeps a wrap-up's reason when the agent ends the call during its goodbye", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, closed } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    void controller.wrapUp("service_restart");
    await sayGoodbye(socket);
    expect(endOnClose(socket, closed)).toBe("service_restart");
  });

  // spam_ended is the one disposition that isn't billed, so spam outranks the wrap-up.
  it("records spam when the agent ends a call for spam during a wrap-up", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, closed } = setup({ generate: endingAgent(holder, "spam") });
    holder.controller = controller;
    void controller.wrapUp("duration_limit");
    await sayGoodbye(socket);
    expect(endOnClose(socket, closed)).toBe("spam");
  });

  it("records a timeout after the caller kept the call going with the timeout's reason", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, closed } = setup({ generate: endingAgent(holder, "caller_finished") });
    holder.controller = controller;
    await sayGoodbye(socket);
    await vi.advanceTimersByTimeAsync(2_000);
    socket.emit("session.input_transcript.delta", { delta: "Oh wait, one more thing.", start_ms: 2_600, end_ms: 3_000 });
    void controller.wrapUp("silence_timeout");
    expect(endOnClose(socket, closed)).toBe("silence_timeout");
  });

  it.each(["spam", "abuse"] as const)("records a call the agent ended for %s with that reason", async (reason) => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, closed } = setup({ generate: endingAgent(holder, reason) });
    holder.controller = controller;
    await sayGoodbye(socket);
    expect(endOnClose(socket, closed)).toBe(reason);
  });
});

describe("LiveCallController end reason", () => {
  it.each([
    ["remote_hangup", "caller_hung_up"],
    ["close_requested", "caller_finished"],
    ["expired", "session_expired"],
    ["content", "content_blocked"],
    [undefined, "connection_lost"],
  ])("takes a session closed for %s, with nothing else ending the call, as %s", (reason, end) => {
    const { socket, closed } = setup();
    socket.emit("session.closed", { reason });
    expect(closed).toEqual([expect.objectContaining({ end })]);
  });

  it("takes a sideband that dropped as a lost connection", () => {
    const { socket, closed } = setup();
    socket.emit("close");
    expect(closed).toEqual([expect.objectContaining({ end: "connection_lost" })]);
  });

  // A REFER that OpenAI accepts ends its leg, so session.closed can beat the answer.
  it("counts the call as transferred once the REFER goes out, even when the session closes first", async () => {
    fakeTimers();
    const { socket, controller, closed } = setup({ refer: vi.fn(() => new Promise(() => undefined)) });
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_400);
    void controller.wrapUp("silence_timeout");
    socket.emit("session.closed", { reason: "remote_hangup" });
    expect(closed).toEqual([expect.objectContaining({ end: "transferred" })]);
  });

  it("drops the transfer when it fails, so the call keeps its own reason", async () => {
    fakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { socket, controller, closed, transfers } = setup({ refer: vi.fn().mockRejectedValueOnce(new Error("Transfer not allowed")) });
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_400);
    expect(transfers).toEqual(["referring", "failed"]);
    socket.emit("session.closed", { reason: "remote_hangup" });
    expect(closed).toEqual([expect.objectContaining({ end: "caller_hung_up" })]);
  });
});

describe("LiveCallController transcript and silence", () => {
  it("reports the actual model when a late SIP attach only sees session.closed", () => {
    const { socket, closed } = setup({ phone: true });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 90 }, session: { model: "gpt-live-1.1" } });
    expect(closed).toEqual([expect.objectContaining({ sessionModel: "gpt-live-1.1", billedSeconds: 90 })]);
  });

  // On a December 5 call, saved times marked when each line ended, so a
  // long reply read as 14 seconds of silence where the caller waited under 3.
  it("reports when each turn started and ended on the wall clock, placed by the caller's transcript", async () => {
    fakeTimers();
    const callStart = new Date("2026-12-05T15:00:00.000Z");
    vi.setSystemTime(callStart);
    const at = (ms: number) => new Date(callStart.getTime() + ms);
    const { socket, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling. ", start_ms: 500, end_ms: 1_200 });
    socket.emit("session.output_transcript.delta", { delta: "How can I help?", start_ms: 1_200, end_ms: 1_800 });
    // The caller's words arrive as they end, which places the timeline.
    await vi.advanceTimersByTimeAsync(4_500);
    socket.emit("session.input_transcript.delta", { delta: "Are you open on Sunday?", start_ms: 3_000, end_ms: 4_500 });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 5 } });
    expect(turns).toEqual([
      { sequence: 1, speaker: "assistant", text: "Thanks for calling. How can I help?", startedAt: at(500), endedAt: at(1_800), interrupted: false },
      { sequence: 2, speaker: "caller", text: "Are you open on Sunday?", startedAt: at(3_000), endedAt: at(4_500), interrupted: false },
    ]);
  });

  it("leaves turn times out until the caller's transcript places the timeline", () => {
    const { socket, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling.", start_ms: 500, end_ms: 1_200 });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 2 } });
    expect(turns).toEqual([{ sequence: 1, speaker: "assistant", text: "Thanks for calling.", interrupted: false }]);
  });

  it("marks an agent turn interrupted when the caller starts speaking before it ends", () => {
    const { socket, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "I can book you in for Tuesday at", start_ms: 500, end_ms: 3_000 });
    socket.emit("session.input_transcript.delta", { delta: "Actually, Wednesday.", start_ms: 2_600, end_ms: 3_400 });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 4 } });
    expect(turns.map((turn) => [turn.speaker, turn.interrupted])).toEqual([["assistant", true], ["caller", false]]);
  });

  it("counts the agent's loud audio past its transcript as still speaking", () => {
    const { socket, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "Our address is 12", start_ms: 500, end_ms: 3_000 });
    socket.emit("session.output_audio.delta", { delta: pcm(8_000), start_ms: 3_000, end_ms: 3_400 });
    socket.emit("session.input_transcript.delta", { delta: "Sorry, what?", start_ms: 3_200, end_ms: 3_800 });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 4 } });
    expect(turns[0]).toMatchObject({ speaker: "assistant", interrupted: true });
  });

  it("doesn't mark a turn the caller spoke after, a lagging caller transcript, or a key press", async () => {
    fakeTimers();
    const { socket, turns } = setup();
    socket.emit("session.output_transcript.delta", { delta: "How can I help?", start_ms: 500, end_ms: 1_500 });
    socket.emit("session.input_transcript.delta", { delta: "Are you open?", start_ms: 2_000, end_ms: 2_800 });
    socket.emit("session.output_transcript.delta", { delta: "Yes, until 5.", start_ms: 3_500, end_ms: 4_500 });
    // Words said before this reply began, transcribed after it.
    socket.emit("session.input_transcript.delta", { delta: "Today?", start_ms: 3_000, end_ms: 3_400 });
    socket.emit("session.output_transcript.delta", { delta: "Press 1 to confirm.", start_ms: 5_000, end_ms: 7_000 });
    // The key press lands at 5.8 s on the timeline, while the agent still speaks.
    await vi.advanceTimersByTimeAsync(3_000);
    socket.emit("transport.dtmf.received", { event: "1" });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 8 } });
    expect(turns.map((turn) => turn.interrupted)).toEqual([false, false, false, false, false, false]);
    expect(turns.at(-1)).toMatchObject({ speaker: "caller", text: " [pressed 1]", startedAt: expect.any(Date) });
  });

  it("keeps the model from session.started when the SIP sideband disconnects", () => {
    const { socket, closed } = setup({ phone: true });
    socket.emit("session.started", { session: { model: "gpt-live-1" } });
    socket.emit("close");
    expect(closed).toEqual([expect.objectContaining({ sessionModel: "gpt-live-1", usageConfirmed: false })]);
  });

  it("reports finished turns in order and the billed seconds on close", () => {
    const { socket, turns, closed } = setup();
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling.", end_ms: 500 });
    socket.emit("session.input_transcript.delta", { delta: "Hi, ", end_ms: 1_000 });
    socket.emit("session.input_transcript.delta", { delta: "are you open?", end_ms: 1_500 });
    expect(turns).toEqual([{ sequence: 1, speaker: "assistant", text: "Thanks for calling.", startedAt: expect.any(Date), endedAt: expect.any(Date), interrupted: false }]);
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 42 } });
    expect(turns.at(-1)).toEqual({ sequence: 2, speaker: "caller", text: "Hi, are you open?", startedAt: expect.any(Date), endedAt: expect.any(Date), interrupted: false });
    expect(closed).toEqual([expect.objectContaining({ billedSeconds: 42, usageConfirmed: true, closeReason: "remote_hangup" })]);
  });

  it("reports what the caller heard from the sideband's timeline on close", () => {
    const { socket, closed } = setup();
    socket.emit("session.output_audio.delta", { delta: "", start_ms: 1_100, end_ms: 2_000 });
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling.", start_ms: 1_150, end_ms: 1_900 });
    socket.emit("session.input_transcript.delta", { delta: "Are you open today?", start_ms: 3_000, end_ms: 4_200 });
    socket.emit("session.output_audio.delta", { delta: "", start_ms: 5_000, end_ms: 6_000 });
    socket.emit("session.output_transcript.delta", { delta: "Yes, until 5.", start_ms: 5_050, end_ms: 5_900 });
    socket.emit("session.closed", { reason: "remote_hangup" });
    // Reflected audio covers silence too, so only the transcript marks speech.
    expect(closed[0]?.latency).toEqual({ firstSpeechMs: 1_150, greetedFirst: true, answerGapsMs: [850], speechSource: "transcript" });
  });

  it("times out after a stretch of silence, which reflected audio doesn't interrupt", async () => {
    fakeTimers();
    const { socket, onTimeout } = setup({ silenceTimeoutMs: 75_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    socket.emit("session.input_transcript.delta", { delta: "Hello?", end_ms: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    socket.emit("session.output_audio.delta", { delta: "", start_ms: 119_000, end_ms: 120_000 });
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTimeout).toHaveBeenCalledWith("silence_timeout");
  });

  it("counts the reflected output audio on close", () => {
    const { socket, closed } = setup();
    socket.emit("session.output_audio.delta", { delta: "", start_ms: 0, end_ms: 500 });
    socket.emit("session.output_audio.delta", { delta: "AAAA", start_ms: 500, end_ms: 1_000 });
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 1 } });
    expect(closed[0]?.outputAudio).toEqual({ deltas: 2, firstStartMs: 0, coveredMs: 1_000, payloadBytes: 4 });
  });

  it("doesn't time out while a request is still being answered", async () => {
    fakeTimers();
    let finish!: () => void;
    const { socket, onTimeout } = setup({ silenceTimeoutMs: 75_000, generate: async () => { await new Promise<void>((resolve) => { finish = resolve; }); return reply("Done."); } });
    delegate(socket, "item_1", "Can you check that?", 1_000);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(onTimeout).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(75_000);
    expect(onTimeout).toHaveBeenCalledWith("silence_timeout");
  });

  const checkIns = (socket: FakeSocket) => sentOfType(socket, "session.commentary.append").filter((event) => event.event_id.startsWith("check_in_"));

  // The call opens as production's do: the session starts, the worker sends
  // the greeting, and GPT-Live says it at `greetedAt` milliseconds.
  async function greetedCall(options: Parameters<typeof setup>[0] = {}, greetedAt = 1_000) {
    const call = setup({ silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000, ...options });
    call.socket.socket.emit("open");
    startSession(call.socket);
    await vi.advanceTimersByTimeAsync(500);
    call.socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    await vi.advanceTimersByTimeAsync(greetedAt - 500);
    call.socket.emit("session.output_transcript.delta", { delta: "Thanks for calling Northside Plumbing.", start_ms: greetedAt, end_ms: greetedAt + 1_500 });
    return call;
  }

  it("asks twice whether the caller is still there, then times out", async () => {
    fakeTimers();
    const { socket, onTimeout } = await greetedCall();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toEqual([expect.objectContaining({ delegation_id: null, event_id: "check_in_1", content: expect.stringContaining("still there") })]);
    // The agent asking doesn't count as the caller answering.
    socket.emit("session.output_transcript.delta", { delta: "Are you still there?", start_ms: 11_500, end_ms: 12_500 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(checkIns(socket)).toHaveLength(2);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onTimeout).toHaveBeenCalledWith("silence_timeout");
    expect(checkIns(socket)).toHaveLength(2);
  });

  it("starts the check-ins over once the caller answers", async () => {
    fakeTimers();
    const { socket, onTimeout } = await greetedCall();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(checkIns(socket)).toHaveLength(2);
    socket.emit("session.input_transcript.delta", { delta: "Sorry, I'm here.", start_ms: 21_500, end_ms: 22_500 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(checkIns(socket).map((event) => event.event_id)).toEqual(["check_in_1", "check_in_2", "check_in_3"]);
    expect(checkIns(socket)[2]?.content).toBe(checkIns(socket)[0]?.content);
  });

  // On calls from November 26 to 30, a check-in or a second greeting came
  // before the caller had heard the first one.
  it("doesn't count silence until the greeting has been heard", async () => {
    fakeTimers();
    const { socket } = await greetedCall({}, 11_000);
    // The first command went unspoken, so the worker sent another at 5 seconds.
    expect(greetings(socket)).toHaveLength(2);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  it("counts silence from when the agent's audio finishes playing, which can trail its transcript", async () => {
    fakeTimers();
    const { socket } = await greetedCall();
    // The caller's words place the session timeline: 2,000 ms in, now.
    await vi.advanceTimersByTimeAsync(1_000);
    socket.emit("session.input_transcript.delta", { delta: "Are you open today?", start_ms: 1_200, end_ms: 2_000 });
    // The whole answer's transcript arrives at once, though it plays until 9,000 ms.
    socket.emit("session.output_transcript.delta", { delta: "Yes, we're open until five today, and on Saturday from nine to noon.", start_ms: 2_500, end_ms: 9_000 });
    await vi.advanceTimersByTimeAsync(16_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  // On a call on December 2, GPT-Live started speaking an answer 25 to 38
  // seconds after the worker sent it, and a check-in came on top of it.
  async function answerSent() {
    const call = await greetedCall();
    // The caller's words place the session timeline: 3,000 ms in, now.
    await vi.advanceTimersByTimeAsync(2_000);
    delegate(call.socket, "item_1", "Which voices do you have?", 3_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentOfType(call.socket, "session.commentary.append").map((event) => event.event_id)).toContain("answer_item_1");
    return call;
  }

  it("doesn't check in on an answer that hasn't been spoken yet, and counts silence once it plays", async () => {
    fakeTimers();
    const { socket } = await answerSent();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(checkIns(socket)).toHaveLength(0);
    // GPT-Live speaks the answer 29,000 ms in, and it plays until 33,000 ms.
    socket.emit("session.output_transcript.delta", { delta: "We have six voices, three female and three male.", start_ms: 29_000, end_ms: 33_000 });
    await vi.advanceTimersByTimeAsync(13_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  it("still checks in when an answer goes unspoken for 40 seconds", async () => {
    fakeTimers();
    const { socket, onTimeout } = await answerSent();
    // The answer went out between 3 and 4 seconds in.
    await vi.advanceTimersByTimeAsync(38_900);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(checkIns(socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(checkIns(socket)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onTimeout).toHaveBeenCalledWith("silence_timeout");
  });

  it("counts silence once the greeting commands have gone unspoken", async () => {
    fakeTimers();
    const { socket } = setup({ silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000 });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(0);
    // OpenAI never acknowledges the command, so it isn't sent again, and silence counts 6.5 seconds after it.
    await vi.advanceTimersByTimeAsync(16_499);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  it("counts silence from the start of a browser call whose agent doesn't greet", async () => {
    fakeTimers();
    const { socket } = setup({ phone: false, silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000, setup: Promise.resolve({ agent: { generate: vi.fn() } as never }) });
    socket.socket.emit("open");
    // The browser takes 3 seconds to connect its audio.
    await vi.advanceTimersByTimeAsync(3_000);
    startSession(socket);
    socket.emit("session.input_audio.append", { audio: pcm(20) });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  // A browser call's session starts after the worker attaches, so the worker
  // sees session.started. A session that never starts has no greeting and no
  // check-ins, and ends at the caller's hangup or the duration limit.
  it("leaves a browser call whose session never starts to the duration limit", async () => {
    fakeTimers();
    const { socket, onTimeout } = setup({ phone: false, silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000, maxDurationMs: 120_000 });
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(89_999);
    expect(greetings(socket)).toHaveLength(0);
    expect(checkIns(socket)).toHaveLength(0);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("duration_limit");
  });

  it("counts silence from the attach when re-attaching to a call under way", async () => {
    fakeTimers();
    const { socket } = setup({ silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000, firstEventTimeoutMs: 5_000 });
    socket.socket.emit("open");
    // The session answers, 60 seconds into the call.
    socket.emit("event", { type: "session.output_audio.delta", start_ms: 60_000, end_ms: 60_100 });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkIns(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkIns(socket)).toHaveLength(1);
  });

  // The admin asks the worker to close a browser session the caller left,
  // and OpenAI takes up to 15 seconds to confirm it.
  it("never asks a closing session whether the caller is still there", async () => {
    fakeTimers();
    const { socket, controller, onTimeout } = setup({ phone: false, silenceCheckInMs: 10_000, silenceTimeoutMs: 10_000 });
    socket.socket.emit("open");
    startSession(socket);
    socket.emit("session.input_audio.append", { audio: pcm(20) });
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling Northside Plumbing.", start_ms: 600, end_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(greetings(socket)).toHaveLength(1);
    controller.endSession();
    expect(sentOfType(socket, "session.close")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(checkIns(socket)).toHaveLength(0);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("stops the silence timer once the call starts ending, whatever the agent says next", async () => {
    fakeTimers();
    const { socket, controller, onTimeout } = await greetedCall();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(checkIns(socket)).toHaveLength(2);
    controller.end("spam");
    // The goodbye is the agent's speech, which used to start the silence timer again.
    socket.emit("session.output_transcript.delta", { delta: "Goodbye.", start_ms: 21_500, end_ms: 22_000 });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(checkIns(socket)).toHaveLength(2);
  });
});

describe("LiveCallController wrap-up", () => {
  it("tells GPT-Live why the call is ending, and hangs up once the goodbye has played", async () => {
    fakeTimers();
    const { socket, controller, hangup, closed } = setup();
    // The caller's words place the session timeline: 1,000 ms in, now.
    socket.emit("session.input_transcript.delta", { delta: "So about that quote...", start_ms: 500, end_ms: 1_000 });
    const done = controller.wrapUp("duration_limit");
    expect(sentOfType(socket, "session.commentary.append")).toEqual([expect.objectContaining({ delegation_id: null, event_id: "wrap_up_duration_limit", content: expect.stringContaining("reached its time limit") })]);
    await vi.advanceTimersByTimeAsync(1_000);
    // The goodbye runs to 4,500 ms on the timeline: 2.5 seconds from now.
    socket.emit("session.output_transcript.delta", { delta: "I'm sorry, we're out of time. Please call back. Goodbye!", start_ms: 2_000, end_ms: 4_500 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hangup).toHaveBeenCalledWith("live_1");
    socket.emit("session.closed", { reason: "close_requested", usage: { seconds: 300 } });
    await done;
    expect(closed).toEqual([expect.objectContaining({ billedSeconds: 300 })]);
  });

  it("hangs up when GPT-Live stays silent, and asks for the goodbye only once", async () => {
    fakeTimers();
    const { socket, controller, hangup } = setup();
    void controller.wrapUp("silence_timeout");
    void controller.wrapUp("service_restart");
    expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("doesn't ask for a second goodbye once the agent has ended the call", () => {
    const { socket, controller } = setup();
    controller.end("spam");
    void controller.wrapUp("service_restart");
    expect(sentOfType(socket, "session.commentary.append")).toHaveLength(0);
  });

  it("starts the duration limit's goodbye 30 seconds early, or halfway through a call that reserved under a minute", async () => {
    fakeTimers();
    const { onTimeout } = setup({ maxDurationMs: 120_000 });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("duration_limit");
    // A 30-second allowance still gets 15 seconds of talk.
    const short = setup({ maxDurationMs: 30_000 });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(short.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(short.onTimeout).toHaveBeenCalledWith("duration_limit");
  });

  it("counts the goodbye from OpenAI's acknowledgment, so speech already under way doesn't pass for it", async () => {
    fakeTimers();
    const { socket, controller, hangup } = setup();
    // The caller's words place the session timeline: 1,000 ms in, now.
    socket.emit("session.input_transcript.delta", { delta: "And the price?", start_ms: 500, end_ms: 1_000 });
    // The agent is finishing a sentence when the limit hits.
    socket.emit("session.output_transcript.delta", { delta: "It's forty dollars.", start_ms: 900, end_ms: 1_100 });
    void controller.wrapUp("duration_limit");
    await vi.advanceTimersByTimeAsync(300);
    socket.emit("session.commentary.appended", { client_event_id: "wrap_up_duration_limit" });
    // Measured from the request, that sentence would have ended the call by now.
    await vi.advanceTimersByTimeAsync(1_700);
    expect(hangup).not.toHaveBeenCalled();
    // The goodbye starts at 2,500 ms on the timeline and runs to 5,000 ms.
    socket.emit("session.output_transcript.delta", { delta: "We're out of time, please call back. Goodbye!", start_ms: 2_500, end_ms: 5_000 });
    await vi.advanceTimersByTimeAsync(1_800);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });
});

describe("LiveCallController minute top-ups", () => {
  // Five minutes reserved: the goodbye starts at 270 seconds, and the call asks for more at 210.
  it("asks for more minutes a minute before the goodbye, and moves the goodbye by what it gets", async () => {
    fakeTimers();
    const topUp = vi.fn<() => Promise<number>>().mockResolvedValueOnce(300_000).mockResolvedValueOnce(0);
    const { onTimeout } = setup({ maxDurationMs: 300_000, topUp });
    await vi.advanceTimersByTimeAsync(209_999);
    expect(topUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(topUp).toHaveBeenCalledOnce();
    // Ten minutes now: the goodbye moved to 570 seconds, and the next ask to 510.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(topUp).toHaveBeenCalledTimes(2);
    // Nothing more was granted, so the call says goodbye at 570 seconds and asks no more.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("duration_limit");
    expect(topUp).toHaveBeenCalledTimes(2);
  });

  it("says goodbye at the original time when the plan has no minutes left", async () => {
    fakeTimers();
    const topUp = vi.fn(async () => 0);
    const { onTimeout } = setup({ maxDurationMs: 300_000, topUp });
    await vi.advanceTimersByTimeAsync(269_999);
    expect(topUp).toHaveBeenCalledOnce();
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("duration_limit");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(topUp).toHaveBeenCalledOnce();
  });

  it("asks again every 10 seconds after a failure, until the goodbye starts on time", async () => {
    fakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const topUp = vi.fn(async (): Promise<number> => { throw new Error("database unavailable"); });
    const { onTimeout } = setup({ maxDurationMs: 300_000, topUp });
    await vi.advanceTimersByTimeAsync(269_999);
    // At 210, 220, 230, 240, 250 and 260 seconds.
    expect(topUp).toHaveBeenCalledTimes(6);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("duration_limit");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(topUp).toHaveBeenCalledTimes(6);
    expect(error).toHaveBeenCalledWith("[live] live_1 minute top-up failed", "database unavailable");
    error.mockRestore();
  });

  it("asks nothing once the call is ending, and ignores minutes granted after it ended", async () => {
    fakeTimers();
    const endingTopUp = vi.fn(async () => 300_000);
    void setup({ maxDurationMs: 300_000, topUp: endingTopUp }).controller.wrapUp("silence_timeout");
    await vi.advanceTimersByTimeAsync(210_000);
    expect(endingTopUp).not.toHaveBeenCalled();

    let grant!: (ms: number) => void;
    const topUp = vi.fn(() => new Promise<number>((resolve) => { grant = resolve; }));
    const { socket, onTimeout } = setup({ maxDurationMs: 300_000, topUp });
    await vi.advanceTimersByTimeAsync(210_000);
    expect(topUp).toHaveBeenCalledOnce();
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 210 } });
    grant(300_000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(topUp).toHaveBeenCalledOnce();
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("asks at once when the reservation is already inside the last minute and a half", async () => {
    fakeTimers();
    const topUp = vi.fn(async () => 300_000);
    const { onTimeout } = setup({ maxDurationMs: 30_000, topUp });
    await vi.advanceTimersByTimeAsync(0);
    expect(topUp).toHaveBeenCalledOnce();
    // 330 seconds in all, so the goodbye starts at 300 instead of 15.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe("LiveCallController transfer", () => {
  it("refers the call only after the announcement has played, and completes it when the destination answers", async () => {
    fakeTimers();
    const holder: { controller?: LiveCallController } = {};
    const { socket, controller, refer, transfers } = setup({ generate: async () => { holder.controller!.transferAfterAnnouncement("tel:+14165550199"); return reply("The call is being transferred to a person at the business now."); } });
    holder.controller = controller;
    // Outbound leg events mean nothing before a REFER.
    socket.emit("transport.answered", { type: "transport.answered", session_id: "live_1" });
    delegate(socket, "item_1", "Can I talk to someone?", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1);
    // The announcement runs to 3,000 ms on the timeline: 2 seconds from now.
    socket.emit("session.output_transcript.delta", { delta: "Sure, connecting you now.", start_ms: 1_500, end_ms: 3_000 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(refer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refer).toHaveBeenCalledWith("live_1", { target_uri: "tel:+14165550199" });
    expect(transfers).toEqual(["referring", "referred"]);
    socket.emit("transport.answered", { type: "transport.answered", session_id: "live_1" });
    expect(transfers).toEqual(["referring", "referred", "completed"]);
  });

  it("tells GPT-Live to offer a message when OpenAI refuses the REFER or the destination fails", async () => {
    fakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refer = vi.fn().mockRejectedValueOnce(new Error("Transfer not allowed")).mockResolvedValue(undefined);
    const { socket, controller, transfers } = setup({ refer });
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_400);
    expect(transfers).toEqual(["referring", "failed"]);
    expect(sentOfType(socket, "session.instructions.append")).toEqual([expect.objectContaining({ delegation_id: null, content: expect.stringContaining("offer to take a message") })]);
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_400);
    socket.emit("transport.failed", { type: "transport.failed", session_id: "live_1", error: { code: "busy", message: "Busy Here", type: "call_error" } });
    expect(transfers).toEqual(["referring", "failed", "referring", "referred", "failed"]);
    expect(sentOfType(socket, "session.instructions.append")).toHaveLength(2);
  });

  it("starts no second transfer while one is under way, nor once the call is ending", () => {
    const { controller } = setup();
    expect(controller.transferAfterAnnouncement("tel:+14165550199")).toBe(true);
    expect(controller.transferAfterAnnouncement("tel:+14165550199")).toBe(false);
    const ending = setup();
    ending.controller.end("spam");
    expect(ending.controller.transferAfterAnnouncement("tel:+14165550199")).toBe(false);
  });

  it("sends no REFER when the call starts ending during the announcement", async () => {
    fakeTimers();
    const { controller, refer, transfers } = setup();
    controller.transferAfterAnnouncement("tel:+14165550199");
    void controller.wrapUp("duration_limit");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refer).not.toHaveBeenCalled();
    expect(transfers).toEqual([]);
  });

  it("takes a REFER with no outcome after 70 seconds as failed, so another transfer can be tried", async () => {
    fakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { socket, controller, refer, transfers } = setup();
    controller.transferAfterAnnouncement("tel:+14165550199");
    // With no announcement heard, the REFER goes out 4.2 seconds in.
    await vi.advanceTimersByTimeAsync(4_200);
    expect(transfers).toEqual(["referring", "referred"]);
    // Neither session.closed nor a transport outcome: the caller is still on the session.
    await vi.advanceTimersByTimeAsync(69_999);
    expect(transfers).toEqual(["referring", "referred"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(transfers).toEqual(["referring", "referred", "failed"]);
    expect(sentOfType(socket, "session.instructions.append")).toEqual([expect.objectContaining({ content: expect.stringContaining("offer to take a message") })]);
    expect(controller.transferAfterAnnouncement("tel:+14165550199")).toBe(true);
    await vi.advanceTimersByTimeAsync(4_400);
    expect(refer).toHaveBeenCalledTimes(2);
  });

  it("stops waiting for the transfer's outcome once the session closes", async () => {
    fakeTimers();
    const { socket, controller, transfers } = setup();
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_400);
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 20 } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transfers).toEqual(["referring", "referred"]);
  });

  it("keeps a transfer that Twilio closes 32 seconds after a slow answer", async () => {
    fakeTimers();
    const { socket, controller, transfers } = setup();
    controller.transferAfterAnnouncement("tel:+14165550199");
    await vi.advanceTimersByTimeAsync(4_200);
    // The destination rings for 30 seconds, then Twilio hangs up OpenAI's leg 32 seconds after the answer.
    await vi.advanceTimersByTimeAsync(62_000);
    socket.emit("session.closed", { reason: "remote_hangup", usage: { seconds: 70 } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transfers).toEqual(["referring", "referred"]);
  });
});

describe("LiveCallController late attach", () => {
  // Like the SDK: "event" for every message, then the event by its type.
  const receive = (socket: FakeSocket, event: Record<string, unknown>) => {
    socket.emit("event", event);
    socket.emit(event.type as string, event);
  };

  it("notices an attach that missed the start of the call, and tells the agent", async () => {
    const { socket, generate, closed } = setup();
    receive(socket, { type: "session.input_transcript.delta", delta: "and it's leaking under the sink.", start_ms: 8_200, end_ms: 9_000 });
    receive(socket, { type: "session.delegation.created", delegation: { id: "item_1" }, offset_ms: 8_900 });
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    expect(generate.mock.calls[0]![0].prompt).toContain("The conversation above is missing its start, because the backend joined the call late.");
    socket.emit("session.closed", { reason: "remote_hangup" });
    expect(closed[0]).toMatchObject({ lateAttach: true, firstEventMs: 8_200 });
  });

  it("doesn't flag an attach that saw session.started", async () => {
    const { socket, generate, closed } = setup();
    receive(socket, { type: "session.started" });
    receive(socket, { type: "session.input_transcript.delta", delta: "Hi, are you open today?", start_ms: 4_000, end_ms: 5_000 });
    receive(socket, { type: "session.delegation.created", delegation: { id: "item_1" }, offset_ms: 4_900 });
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    expect(generate.mock.calls[0]![0].prompt).not.toContain("missing its start");
    socket.emit("session.closed", { reason: "remote_hangup" });
    expect(closed[0]).toMatchObject({ lateAttach: false, firstEventMs: 4_000 });
  });

  it("flags a phone attach that never sees session.started", async () => {
    fakeTimers();
    const { socket, closed } = setup();
    socket.socket.emit("open");
    await vi.advanceTimersByTimeAsync(3_500);
    socket.emit("session.closed", { reason: "remote_hangup" });
    expect(closed[0]?.lateAttach).toBe(true);
  });
});

describe("LiveCallController keypad input", () => {
  it("records a keypress as caller input that the next request sees, and counts it as activity", async () => {
    fakeTimers();
    const { socket, generate, onTimeout } = setup({ silenceTimeoutMs: 75_000 });
    socket.emit("session.input_transcript.delta", { delta: "I have a billing question.", start_ms: 500, end_ms: 1_000 });
    socket.emit("session.output_transcript.delta", { delta: "Press 1 to confirm.", start_ms: 1_500, end_ms: 3_000 });
    await vi.advanceTimersByTimeAsync(70_000);
    socket.emit("transport.dtmf.received", { type: "transport.dtmf.received", event: "1", event_id: "evt_1" });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(onTimeout).not.toHaveBeenCalled();
    socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 70_900 });
    await vi.advanceTimersByTimeAsync(0);
    expect(generate.mock.calls[0]![0].prompt).toContain("Receptionist: Press 1 to confirm.\nCaller: [pressed 1]");
  });

  it("leaves the key out of the transcript when the business takes PINs on the keypad", async () => {
    fakeTimers();
    const generate = vi.fn<Generate>(async () => reply("Sure."));
    const { socket } = setup({ setup: Promise.resolve({ agent: { generate } as never, greeting: "Hi.", maskKeypad: true }) });
    await vi.advanceTimersByTimeAsync(0);
    socket.emit("session.input_transcript.delta", { delta: "I want to cancel.", start_ms: 500, end_ms: 1_000 });
    for (const key of ["4", "8", "0", "6"]) socket.emit("transport.dtmf.received", { type: "transport.dtmf.received", event: key, event_id: `evt_${key}` });
    socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(300);
    const prompt = generate.mock.calls[0]![0].prompt;
    expect(prompt).toContain("Caller: I want to cancel. [pressed a key] [pressed a key] [pressed a key] [pressed a key]");
    expect(prompt).not.toMatch(/pressed [0-9]/);
  });
});

describe("LiveCallController keypad PIN", () => {
  // Every sideband event has its own event_id, even for the same key pressed again.
  let pressed = 0;
  const press = (socket: FakeSocket, keys: string) => {
    for (const key of keys) socket.emit("transport.dtmf.received", { type: "transport.dtmf.received", event: key, event_id: `evt_key_${++pressed}` });
  };
  const accepted = { status: "accepted" as const, result: { ok: true, status: "passcode_verified", verificationId: "verification_1", appointmentId: "appointment_1", action: "cancel" } };
  const passcodeAppends = (socket: FakeSocket) => sentOfType(socket, "session.instructions.append").filter((event) => event.event_id.startsWith("passcode_"));

  it("checks the PIN at the pound key, keeps it out of the transcript, and tells GPT-Live and the next request the outcome", async () => {
    fakeTimers();
    const generate = vi.fn<Generate>(async () => reply("Your appointment is cancelled."));
    const { controller, socket } = setup({ generate });
    const check = vi.fn(async () => accepted);
    socket.emit("session.input_transcript.delta", { delta: "Cancel my appointment.", start_ms: 500, end_ms: 1_000 });
    expect(controller.collectPasscode(check)).toBe(true);
    press(socket, "480613#");
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledWith("480613");
    expect(passcodeAppends(socket)).toEqual([expect.objectContaining({ delegation_id: null, event_id: "passcode_1", content: "The caller typed their PIN on the keypad and it was accepted. In the language of the conversation, tell them briefly, then ask whether to go ahead with the change they asked for." })]);

    // Keys after the check are ordinary input again.
    press(socket, "5");
    socket.emit("session.input_transcript.delta", { delta: " Yes, go ahead.", start_ms: 9_000, end_ms: 9_500 });
    socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 9_600 });
    await vi.advanceTimersByTimeAsync(300);
    const prompt = generate.mock.calls[0]![0].prompt;
    expect(prompt).toContain("Caller: Cancel my appointment. [typed a PIN] [pressed 5] Yes, go ahead.");
    expect(prompt).not.toContain("480613");
    expect(prompt).toContain('Keypad PIN check in this call. The caller typed the PIN on the keypad, so it isn\'t in the conversation:\n{"ok":true,"status":"passcode_verified","verificationId":"verification_1","appointmentId":"appointment_1","action":"cancel"}');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("starts over at the star key, and checks a PIN after a pause or at the longest length", async () => {
    fakeTimers();
    const { controller, socket } = setup();
    const check = vi.fn<(passcode: string) => Promise<{ status: "retry" | "accepted"; attemptsLeft?: number; result: object }>>()
      .mockResolvedValueOnce({ status: "retry", attemptsLeft: 2, result: { ok: false, status: "passcode_pending", attemptsLeft: 2 } })
      .mockResolvedValueOnce(accepted);
    controller.collectPasscode(check);
    press(socket, "12*4806");
    await vi.advanceTimersByTimeAsync(5_999);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenLastCalledWith("4806");
    expect(passcodeAppends(socket).at(-1)?.content).toBe("The PIN the caller typed on the keypad didn't match, and they have 2 more tries. In the language of the conversation, tell them briefly and ask them to type it again, then press the pound key.");

    // The capture stays on for another try.
    press(socket, "48061397");
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenLastCalledWith("48061397");
    expect(passcodeAppends(socket).map((event) => event.event_id)).toEqual(["passcode_1", "passcode_2"]);
  });

  it("ignores keys while the PIN is being checked, and waits for more than a short PIN", async () => {
    fakeTimers();
    const { controller, socket } = setup();
    let finish: (outcome: typeof accepted) => void = () => undefined;
    const check = vi.fn(() => new Promise<typeof accepted>((resolve) => { finish = resolve; }));
    controller.collectPasscode(check);
    press(socket, "#123");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(check).not.toHaveBeenCalled();
    press(socket, "4#");
    press(socket, "999#");
    finish(accepted);
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith("1234");
  });

  it("stops taking a PIN after a minute without keys", async () => {
    fakeTimers();
    const generate = vi.fn<Generate>(async () => reply("Sure."));
    const { controller, socket } = setup({ generate });
    const check = vi.fn(async () => accepted);
    controller.collectPasscode(check);
    press(socket, "12");
    await vi.advanceTimersByTimeAsync(60_000);
    press(socket, "3456#");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(check).not.toHaveBeenCalled();
    expect(passcodeAppends(socket)).toEqual([]);
    socket.emit("session.delegation.created", { delegation: { id: "item_1" }, offset_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(300);
    expect(generate.mock.calls[0]![0].prompt).toContain("[pressed 3] [pressed 4] [pressed 5] [pressed 6] [pressed #]");
  });

  it("tells GPT-Live to offer the team when the PIN wasn't accepted or couldn't be checked", async () => {
    fakeTimers();
    const { controller, socket } = setup();
    controller.collectPasscode(async () => ({ status: "failed", reason: "The PIN didn't match, and there are no tries left on this call.", result: { ok: false, status: "failed" } }));
    press(socket, "1111#");
    await vi.advanceTimersByTimeAsync(0);
    expect(passcodeAppends(socket).at(-1)?.content).toBe("The PIN the caller typed on the keypad wasn't accepted. The PIN didn't match, and there are no tries left on this call. In the language of the conversation, tell them briefly and offer to pass their request to the team.");

    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    controller.collectPasscode(async () => { throw new Error("database unavailable"); });
    press(socket, "4806#");
    await vi.advanceTimersByTimeAsync(0);
    expect(passcodeAppends(socket).at(-1)?.content).toBe("The PIN the caller typed on the keypad wasn't accepted. The PIN couldn't be checked. In the language of the conversation, tell them briefly and offer to pass their request to the team.");
    error.mockRestore();
  });

  it("takes no PIN once the call is ending", async () => {
    fakeTimers();
    const { controller, socket } = setup();
    let finish: (outcome: typeof accepted) => void = () => undefined;
    controller.collectPasscode(() => new Promise<typeof accepted>((resolve) => { finish = resolve; }));
    press(socket, "4806#");
    socket.emit("session.closed", { reason: "remote_hangup" });
    finish(accepted);
    await vi.advanceTimersByTimeAsync(0);
    expect(passcodeAppends(socket)).toEqual([]);
    expect(controller.collectPasscode(async () => accepted)).toBe(false);
  });
});

// The SDK's sideband types leave session.output_audio.delta out. If it stops
// arriving, the transcript alone keeps the timing working.
describe("LiveCallController without reflected output audio", () => {
  it("hears the greeting in the transcript, so it sends no retry", async () => {
    fakeTimers();
    const greetingEvents: GreetingEvent[] = [];
    const { socket } = setup({ onGreeting: (event) => greetingEvents.push(event) });
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(500);
    socket.emit("session.commentary.appended", { client_event_id: "greeting_1" });
    socket.emit("session.output_transcript.delta", { delta: "Thanks for calling Northside Plumbing.", start_ms: 600, end_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(greetings(socket)).toHaveLength(1);
    expect(greetingEvents.at(-1)).toMatchObject({ step: "spoken", attempt: 1 });
  });

  it("sends the fallback when the transcript stays empty", async () => {
    fakeTimers();
    const { socket } = setup();
    socket.socket.emit("open");
    startSession(socket);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(greetings(socket)).toHaveLength(1);
  });

  it("waits for the goodbye in the transcript to play out before hanging up", async () => {
    fakeTimers();
    const { socket, controller, hangup } = setup();
    socket.emit("session.input_transcript.delta", { delta: "Bye!", start_ms: 500, end_ms: 1_000 });
    controller.end("spam");
    socket.emit("session.output_transcript.delta", { delta: "Goodbye, have a great day!", start_ms: 1_200, end_ms: 4_000 });
    await vi.advanceTimersByTimeAsync(2_800);
    expect(hangup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(hangup).toHaveBeenCalledWith("live_1");
  });

  it("times out after a stretch with no transcript", async () => {
    fakeTimers();
    const { socket, onTimeout } = setup({ silenceTimeoutMs: 75_000 });
    socket.emit("session.output_transcript.delta", { delta: "Anything else?", start_ms: 1_000, end_ms: 2_000 });
    await vi.advanceTimersByTimeAsync(74_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("silence_timeout");
  });
});

describe("isVoice", () => {
  it("tells speech-level audio from silence and line noise", () => {
    expect(isVoice(pcm(0))).toBe(false);
    expect(isVoice(pcm(150))).toBe(false);
    expect(isVoice(pcm(2_000))).toBe(true);
    expect(isVoice("")).toBe(false);
  });
});

describe("LiveCallController replayed sideband events", () => {
  // The SDK hands each parsed event to its "event" listener, then to its type's.
  const deliver = (socket: FakeSocket, event: { type: string } & Record<string, unknown>) => {
    socket.emit("event", event);
    socket.emit(event.type, event);
  };
  const caller = (eventId: string | undefined, text: string, endMs: number) => ({ type: "session.input_transcript.delta", ...(eventId ? { event_id: eventId } : {}), delta: text, start_ms: endMs - 500, end_ms: endMs });
  const delegation = (eventId: string | undefined, id: string, offsetMs: number) => ({ type: "session.delegation.created", ...(eventId ? { event_id: eventId } : {}), delegation: { id }, offset_ms: offsetMs });

  it("handles a request once when a re-attach for the session replays it", async () => {
    const sessions = new SessionEventIds();
    const first = setup({ handledEventIds: sessions.for("live_1") });
    deliver(first.socket, caller("evt_1", "Are you open today?", 900));
    deliver(first.socket, delegation("evt_2", "item_1", 1_000));
    await vi.waitFor(() => expect(sentOfType(first.socket, "session.commentary.append")).toHaveLength(1));
    first.socket.emit("close");

    // The worker starts a new controller for the same session, and the new
    // sideband replays the last 3 seconds as new objects with the same IDs.
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const second = setup({ handledEventIds: sessions.for("live_1") });
    deliver(second.socket, caller("evt_1", "Are you open today?", 900));
    deliver(second.socket, delegation("evt_2", "item_1", 1_000));
    // A request made after the attach still gets its answer.
    deliver(second.socket, caller("evt_3", "Do you take walk-ins?", 4_900));
    deliver(second.socket, delegation("evt_4", "item_2", 5_000));
    await vi.waitFor(() => expect(second.generate).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sentOfType(second.socket, "session.commentary.append")).toHaveLength(1));
    expect(sentOfType(second.socket, "session.commentary.append")[0]).toMatchObject({ delegation_id: "item_2" });
    expect(second.generate.mock.calls[0]![0].prompt).not.toContain("Are you open today?");
    second.socket.emit("close");
    // The replayed words aren't saved again.
    expect(second.turns.map((turn) => turn.text)).toEqual(["Do you take walk-ins?"]);
    expect(info).toHaveBeenCalledWith("[live] live_1 skipped sideband events already handled");
    info.mockRestore();
  });

  it("handles every event with its own ID, and an event its type's listener gets after the \"event\" listener", async () => {
    const { socket, generate } = setup();
    deliver(socket, caller("evt_1", "Are you open today?", 900));
    deliver(socket, delegation("evt_2", "item_1", 1_000));
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    deliver(socket, caller("evt_3", "Do you take walk-ins?", 4_900));
    deliver(socket, delegation("evt_4", "item_2", 5_000));
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append").map((event) => event.delegation_id)).toEqual(["item_1", "item_2"]));
  });

  it("never drops an event without an event_id", async () => {
    const { socket, generate, turns } = setup();
    deliver(socket, caller(undefined, "Are you open today?", 900));
    deliver(socket, caller(undefined, " Are you open today?", 900));
    deliver(socket, delegation(undefined, "item_1", 1_000));
    await vi.waitFor(() => expect(sentOfType(socket, "session.commentary.append")).toHaveLength(1));
    deliver(socket, delegation(undefined, "item_2", 5_000));
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    socket.emit("close");
    expect(turns[0]?.text).toBe("Are you open today? Are you open today?");
  });

  it("skips a replayed error event, so a failed answer's fallback goes out once", async () => {
    const sessions = new SessionEventIds();
    const error = (socket: FakeSocket) => {
      const event = { type: "error", event_id: "evt_9", error: { type: "invalid_request_error", client_event_id: "answer_item_1" } };
      socket.emit("event", event);
      socket.emit("error", Object.assign(new Error("Live API error"), { error: event }));
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = setup({ handledEventIds: sessions.for("live_1") });
    deliver(first.socket, delegation("evt_2", "item_1", 1_000));
    await vi.waitFor(() => expect(sentOfType(first.socket, "session.commentary.append")).toHaveLength(1));
    error(first.socket);
    const fallbacks = (socket: FakeSocket) => socket.sent.filter((event) => event.event_id === "answer_item_1_fallback");
    expect(fallbacks(first.socket)).toHaveLength(1);
    error(first.socket);
    expect(fallbacks(first.socket)).toHaveLength(1);
    vi.restoreAllMocks();
  });
});

describe("SessionEventIds", () => {
  it("keeps the newest IDs of the most recent sessions, within its caps", () => {
    const sessions = new SessionEventIds(2, 3);
    const ids = sessions.for("live_1");
    for (const id of ["a", "b", "c", "d"]) ids.add(id);
    expect(["a", "b", "c", "d"].map((id) => ids.has(id))).toEqual([false, true, true, true]);
    expect(sessions.for("live_1")).toBe(ids);
    sessions.for("live_2");
    sessions.for("live_1");
    // live_2 was attached to longest ago, so it goes first.
    sessions.for("live_3");
    expect(sessions.for("live_1")).toBe(ids);
    expect(sessions.for("live_2").has("a")).toBe(false);
    expect(new RecentEventIds(1).has("a")).toBe(false);
  });
});
