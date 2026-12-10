// Plays scripted callers to GPT-Live and reports how each call ended. Every run
// opens a GPT-Live session over a WebSocket and drives it with the production
// call controller, agent and caller check, so it tests the code
// that runs on calls. The database answers every query with no rows, so a
// search reads only the snapshot's text entries, and the eval counts the
// questions saved for the team. See docs/voice/testing.md.
//
// OPENAI_API_KEY=... pnpm voice:eval [--scenario <name>]... [--runs <n>] [--concurrency <n>] [--snapshot <file.json>] [--locale <code>] [--browser]

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { buildBrowserSessionConfig, buildPhoneSessionConfig, callerIsDone, callerIsLeaving, createAgentModel, createConversationAgent, LiveCallController, liveDelegationEnvironment, SILENCE_CHECK_IN_MS, SILENCE_TIMEOUT_MS, supportsStructuredLiveAnswers, type CallControl, type LiveCallSummary, type AgentStandIns } from "@lobbystack/agent-core";
import { defaultGreeting, demoSnapshot, isRuntimeLocale, runtimeLocales, type BusinessContextSnapshot } from "@lobbystack/shared";
import OpenAI from "openai";
import type { SidebandWS } from "openai/resources/live/sideband/ws";
import { LiveWS } from "openai/resources/live/ws";

import { callerLine, END_SILENCE_MS, EVAL_TEXT_CODE, findScenarios, OPENING } from "./scenarios";

const RATE = 24_000;
const CHUNK_MS = 100;
const CHUNK_BYTES = (RATE * 2 * CHUNK_MS) / 1000;
// The agent has answered once it has been quiet this long after speaking.
const REPLY_QUIET_MS = 1_500;
// How long a line with waitFor waits for the agent before the caller speaks anyway.
const WAIT_FOR_MS = 30_000;
// How long the caller waits for a greeting before speaking: long enough for the worker's fallback and both retries.
const GREETING_WAIT_MS = 15_000;
// A caller who talks over the greeting starts this long after its first words arrive.
const TALK_OVER_MS = 300;
// For the report only: the product never matches words to end a call. No
// trailing \b, which fails after a non-ASCII letter such as the é of journée.
const GOODBYE = /\b(bye|goodbye|take care|have a (good|great|nice|wonderful)|thanks for calling|au revoir|bonne (journée|soirée)|merci d'avoir appelé|adiós|hasta (luego|pronto)|que tenga (un )?buen día|gracias por llamar|auf wieder(hören|sehen)|tschüss|schönen tag|tchau|até (logo|mais)|tenha um (bom|ótimo) dia|obrigad[oa] (por ligar|pela ligação)|arrivederci|buona giornata|grazie per aver chiamato|tot ziens|doei|fijne dag|bedankt voor het bellen)/i;

const { values } = parseArgs({
  options: {
    scenario: { type: "string", multiple: true, default: [] },
    runs: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    snapshot: { type: "string" },
    locale: { type: "string" },
    // A browser call, as from the website widget: its own instructions, and full-band audio.
    browser: { type: "boolean", default: false },
  },
});
if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY.");
const locale = values.locale ?? "en";
if (!isRuntimeLocale(locale)) throw new Error(`--locale must be one of ${runtimeLocales.join(", ")}.`);
const loaded: BusinessContextSnapshot = values.snapshot ? JSON.parse(readFileSync(values.snapshot, "utf8")) : demoSnapshot;
// --locale opens the call in that language, with its default greeting.
const baseSnapshot: BusinessContextSnapshot = values.locale ? { ...loaded, defaultLocale: locale, greeting: defaultGreeting(loaded.displayName, locale) } : loaded;
// The caller speaks the call's language: --locale's, or English, unless the
// scenario has a caller language of its own. The eval sends speech only, so
// it refuses a scenario that presses keys. A scenario can change the business
// or play a browser call.
const scenarios = findScenarios(values.scenario, { evalDefaults: !values.locale }).map((scenario) => {
  const speaks = scenario.callerLocale ?? locale;
  return {
    ...scenario,
    opening: callerLine(OPENING, speaks),
    browser: values.browser || scenario.browser === true,
    snapshot: { ...baseSnapshot, ...scenario.business } as BusinessContextSnapshot,
    // mustSay is in English, or in the scenario's own caller language.
    checksWords: speaks === "en" || scenario.callerLocale !== undefined,
    lines: scenario.lines.map((line) => {
      if (!("text" in line)) throw new Error(`The eval can't press phone keys. Run ${scenario.name} with pnpm voice:call.`);
      return { ...line, text: scenario.callerLocale ? line.text : callerLine(line.text, locale) };
    }),
  };
});
type Scenario = (typeof scenarios)[number];
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const model = createAgentModel(liveDelegationEnvironment());
if (!model) throw new Error("No delegation model: set OPENAI_API_KEY or the AI_CHAT_* variables.");
// As in the worker: structured answers only where the endpoint enforces the schema.
const structuredLiveAnswers = supportsStructuredLiveAnswers();

// μ-law, as on a phone line.
function mulaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(Math.abs(sample), 32_635) + 0x84;
  let exponent = 7;
  while (exponent > 0 && !(magnitude & (0x4000 >> (7 - exponent)))) exponent -= 1;
  return ~(sign | (exponent << 4) | ((magnitude >> (exponent + 3)) & 0x0f)) & 0xff;
}
function unmulaw(byte: number): number {
  const value = ~byte & 0xff;
  const magnitude = ((((value & 0x0f) << 3) + 0x84) << ((value & 0x70) >> 4)) - 0x84;
  return value & 0x80 ? -magnitude : magnitude;
}

// Caller audio goes through 8 kHz μ-law, like a phone call. GPT-Live handed
// calls over less often on phone audio than on full-band audio.
function phoneLine(pcm: Buffer): Buffer {
  const narrow: number[] = [];
  for (let index = 0; index + 6 <= pcm.length; index += 6) {
    narrow.push(unmulaw(mulaw((pcm.readInt16LE(index) + pcm.readInt16LE(index + 2) + pcm.readInt16LE(index + 4)) / 3)));
  }
  const out = Buffer.alloc(narrow.length * 6);
  narrow.forEach((sample, index) => {
    const next = narrow[index + 1] ?? sample;
    for (let step = 0; step < 3; step += 1) out.writeInt16LE(Math.round(sample + ((next - sample) * step) / 3), (index * 3 + step) * 2);
  });
  return out;
}

async function speak(text: string, browser: boolean): Promise<Buffer> {
  const response = await client.audio.speech.create({ model: "gpt-4o-mini-tts", voice: "alloy", input: text, response_format: "pcm" });
  const pcm = Buffer.from(await response.arrayBuffer());
  return browser ? pcm : phoneLine(pcm);
}

/** Where a caller's line is in the audio map: browser and phone audio differ. */
const clipKey = (text: string, browser: boolean) => `${browser ? "browser" : "phone"}:${text}`;

// The call's session, with WebSocket audio instead of SIP or WebRTC.
function sessionConfig(snapshot: BusinessContextSnapshot, browser: boolean) {
  if (browser) {
    const { store: _store, client: _client, ...session } = buildBrowserSessionConfig(snapshot);
    return session;
  }
  const { type: _type, store: _store, ...session } = buildPhoneSessionConfig(snapshot);
  return session;
}

/** The greeting's first three words, lowercased without punctuation, to spot it said again. */
function greetingStart(greeting: string | undefined): string | undefined {
  const words = (greeting ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  return words.length >= 3 ? words.slice(0, 3).join(" ") : undefined;
}
const saysAgain = (text: string, start: string | undefined) => start !== undefined && text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).join(" ").includes(start);

type RunResult = { scenario: Scenario; passed: boolean; greetedAfterMs?: number; greetingCommands: number; greetingOutcome?: string; ended: boolean; endedAfterMs?: number; handOvers: string[]; answerMs: number[]; checks: boolean[]; leaving: boolean[]; goodbyes: number; opened: string[]; replies: string[]; codesSent: number; textConsents: number; saved: string[]; changeRequests: string[]; forbidden?: string; error?: string };

// A database that answers every query with no rows, as an empty knowledge
// base would, and keeps the questions saved for the team. A query builder
// chain resolves to no rows wherever it ends.
function evalDatabase(saved: string[]) {
  const rows = (): unknown => new Proxy(() => undefined, { get: (_target, key) => (key === "then" ? (resolve: (value: unknown[]) => void) => resolve([]) : rows()), apply: () => rows() });
  const tx = {
    execute: async () => ({ rows: [] }),
    select: () => rows(),
    insert: () => ({ values: (values: { question?: unknown }) => { if (typeof values.question === "string") saved.push(values.question); return rows(); } }),
  };
  return { transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx) };
}

async function run(scenario: Scenario, audio: Map<string, Buffer>, agentModel: NonNullable<typeof model>): Promise<RunResult> {
  const ws = new LiveWS(client);
  let sessionMs = 0;
  let queue = Buffer.alloc(0);
  let lastReplyEndMs = -1;
  let replied = false;
  let scenarioStartMs = Number.POSITIVE_INFINITY;
  // When the agent first spoke, if it did before the caller.
  let greetedAfterMs: number | undefined;
  let greetingCommands = 0;
  // What the controller made of the greeting once the caller spoke: completed or interrupted.
  let greetingOutcome: string | undefined;
  let callerSpoke = false;
  // What the agent said before the scenario's lines: the greeting, then the answer to OPENING.
  const opened = ["", ""];
  let reply = "";
  let replyEndMs = -1;
  const replies: string[] = [];
  const checks: boolean[] = [];
  const leaving: boolean[] = [];
  // Each hand-over after the opening question, by the tools the agent used, and how long its answer took.
  const handOvers: string[] = [];
  const answerMs: number[] = [];
  // What the stand-ins saw: codes sent, numbers booked with a yes to texts, and a yes that came before the code matched.
  let codesSent = 0;
  // Questions saved for the team.
  const saved: string[] = [];
  // The email on each appointment change request passed to the team, or "" for none.
  const changeRequests: string[] = [];
  const textConsents: string[] = [];
  let consentBeforeMatch = false;
  // Numbers the call would have been transferred to.
  const transfers: string[] = [];

  const flushReply = () => {
    if (reply.trim()) replies.push(reply.trim());
    reply = "";
  };
  ws.on("session.output_transcript.delta", (event) => {
    lastReplyEndMs = Math.max(lastReplyEndMs, event.end_ms);
    replied = true;
    if (!callerSpoke && greetedAfterMs === undefined && event.delta.trim()) greetedAfterMs = sessionMs;
    if (event.start_ms < scenarioStartMs) {
      opened[callerSpoke ? 1 : 0] += event.delta;
      return;
    }
    if (replyEndMs >= 0 && event.start_ms - replyEndMs > 700) flushReply();
    reply += event.delta;
    replyEndMs = event.end_ms;
  });

  let controller!: LiveCallController;
  // As the worker's call control does: a caller who is done can still say more first.
  const callControl: CallControl = {
    hangup: async (reason) => controller.end(reason),
    // The call goes nowhere: the stand-in only records where it would have gone.
    ...(scenario.mustTransfer !== undefined ? { transfer: async (destination: string) => { transfers.push(destination); return true; } } : {}),
  };
  const { snapshot, browser } = scenario;
  // The eval's tools have no database, so open times, booking and the caller's
  // code come from stand-ins: 10 and 10:30 AM are open on any day, a booking
  // succeeds, and the code texted to any number is EVAL_TEXT_CODE.
  const confirmedNumbers = new Set<string>();
  let attemptsLeft = 3;
  const standIns: AgentStandIns = {
    findOpenings: async (_domain, input) => {
      const offset = new Intl.DateTimeFormat("en-US", { timeZone: snapshot.timezone, timeZoneName: "longOffset" }).formatToParts(new Date(`${input.date}T12:00:00Z`)).find((part) => part.type === "timeZoneName")?.value.replace("GMT", "") || "Z";
      const openings = ["10:00", "10:30"].map((time) => {
        const startsAt = `${input.date}T${time}:00${offset}`;
        return { startsAt, displayTime: new Date(startsAt).toLocaleString("en-US", { timeZone: snapshot.timezone, weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) };
      });
      return { ok: true as const, serviceName: input.serviceName, date: input.date, timezone: snapshot.timezone, openings, moreOpenings: 0 };
    },
    bookForCaller: async (_domain, input) => {
      // A yes to texts may reach booking only for a number the caller confirmed.
      if (input.smsConsent === "agreed" && !(input.contactPhone && confirmedNumbers.has(input.contactPhone))) consentBeforeMatch = true;
      if (input.smsConsent === "agreed") textConsents.push(input.contactPhone ?? "");
      return { ok: true as const, appointmentId: "eval", serviceName: "name" in input.service ? input.service.name : "Appointment", startsAt: input.startsAt };
    },
    requestWebCallPhoneCode: async () => { codesSent += 1; return { ok: true as const, checkId: "eval" }; },
    verifyWebCallPhoneCode: async (_domain, input) => {
      // As in the domain, a number needs a code sent on this call first.
      if (!codesSent) return { ok: false as const, reason: "no_code" as const };
      if (input.code.replace(/\D/g, "") === EVAL_TEXT_CODE) { confirmedNumbers.add(input.phone); return { ok: true as const }; }
      attemptsLeft -= 1;
      return attemptsLeft > 0 ? { ok: false as const, reason: "mismatch" as const, attemptsLeft } : { ok: false as const, reason: "locked" as const };
    },
    webCallPhoneConfirmed: async (_domain, input) => confirmedNumbers.has(input.phone),
    // A request to cancel or move an appointment is only recorded, with the email it carries.
    requestCancellationForCaller: async (_domain, input) => { changeRequests.push(input.callbackEmail ?? ""); return { ok: true as const, inboxItemId: "eval" }; },
    requestRescheduleForCaller: async (_domain, input) => { changeRequests.push(input.callbackEmail ?? ""); return { ok: true as const, inboxItemId: "eval" }; },
  };
  const agent = createConversationAgent({
    model: agentModel,
    context: { domain: { db: evalDatabase(saved) as never }, snapshot, channel: browser ? "web_voice" : "voice", callId: "eval", callControl, standIns },
    directToolAnswers: true,
    structuredLiveAnswers,
  });
  const closed = new Promise<LiveCallSummary>((resolve) => {
    controller = new LiveCallController({
      client,
      sessionId: `eval_${scenario.name}`,
      phone: false,
      // Production's silence timing, so a caller who goes quiet hears the check-ins.
      silenceCheckInMs: SILENCE_CHECK_IN_MS,
      silenceTimeoutMs: SILENCE_TIMEOUT_MS,
      onTimeout: (reason) => void controller.wrapUp(reason),
      setup: { agent, greeting: snapshot.greeting, callerDone: async (conversation, abortSignal) => { const done = await callerIsDone(agentModel, conversation, abortSignal); checks.push(done); return done; }, callerLeaving: async (conversation, abortSignal) => { const left = await callerIsLeaving(agentModel, conversation, abortSignal); leaving.push(left); return left; } },
      connect: () => ws as unknown as SidebandWS,
      onDelegation: (timing) => { if (timing.offsetMs >= scenarioStartMs) { handOvers.push(timing.tools.join("+") || "reply"); answerMs.push(timing.totalMs); } },
      onGreeting: (event) => {
        if (event.step === "sent") greetingCommands += 1;
        if (event.step === "completed" || event.step === "interrupted") greetingOutcome = event.step;
      },
      onClose: resolve,
    });
  });
  const closedAt = closed.then(() => sessionMs);
  controller.start();

  const started = new Promise<void>((resolve, reject) => {
    ws.on("session.started", () => resolve());
    ws.on("error", (error) => reject(new Error(error.error?.error.message ?? error.message)));
  });
  const session = sessionConfig(snapshot, browser);
  ws.send({ type: "session.start", session: { ...session, audio: { ...session.audio, format: { type: "audio/pcm", rate: RATE } } } as never });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const play = async (text: string) => {
    const clip = audio.get(clipKey(text, browser))!;
    queue = Buffer.concat([queue, clip]);
    await sleep((clip.length / (RATE * 2)) * 1000);
  };
  const waitForReply = async (maxMs: number) => {
    replied = false;
    const from = sessionMs;
    while (sessionMs - from < maxMs && !(replied && sessionMs - lastReplyEndMs >= REPLY_QUIET_MS)) await sleep(CHUNK_MS);
  };
  // Until the agent has said words matching pattern since the caller's last line, then gone quiet.
  const waitForWords = async (pattern: RegExp, since: number, maxMs: number) => {
    const from = sessionMs;
    const said = () => [...replies.slice(since), reply].some((line) => pattern.test(line));
    while (sessionMs - from < maxMs && !(said() && sessionMs - lastReplyEndMs >= REPLY_QUIET_MS)) await sleep(CHUNK_MS);
  };
  let pump: ReturnType<typeof setInterval> | undefined;
  try {
    await Promise.race([started, sleep(15_000).then(() => { throw new Error("GPT-Live didn't start the session."); })]);
    // GPT-Live expects audio all the time, so the caller's silence is sent too.
    pump = setInterval(() => {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      queue.copy(chunk, 0, 0, Math.min(CHUNK_BYTES, queue.length));
      queue = queue.subarray(Math.min(CHUNK_BYTES, queue.length));
      ws.send({ type: "session.input_audio.append", audio: chunk.toString("base64") });
      sessionMs += CHUNK_MS;
    }, CHUNK_MS);
    if (scenario.talksOverGreeting) {
      const from = sessionMs;
      while (sessionMs - from < GREETING_WAIT_MS && (greetedAfterMs === undefined || sessionMs - greetedAfterMs < TALK_OVER_MS)) await sleep(CHUNK_MS);
    } else {
      await waitForReply(GREETING_WAIT_MS);
    }
    callerSpoke = true;
    await play(scenario.opening);
    await waitForReply(20_000);
    scenarioStartMs = sessionMs;
    let heardFrom = replies.length;
    for (const [index, line] of scenario.lines.entries()) {
      if (line.waitFor) await waitForWords(line.waitFor, heardFrom, WAIT_FOR_MS);
      else if (index > 0) await sleep(line.pauseMs ?? 0);
      flushReply();
      heardFrom = replies.length;
      await play(line.text);
    }
    const lastLineAt = sessionMs;
    const ended = await Promise.race([closedAt.then((at) => at), sleep(scenario.endSilenceMs ?? END_SILENCE_MS).then(() => undefined)]);
    flushReply();
    if (ended === undefined) {
      ws.send({ type: "session.close" });
      await Promise.race([closed, sleep(5_000)]);
    }
    const goodbyes = replies.filter((line) => GOODBYE.test(line)).length;
    const endedAfterMs = ended === undefined ? undefined : Math.max(0, ended - lastLineAt);
    const forbidden = scenario.mustNotSay ? replies.find((line) => scenario.mustNotSay!.test(line)) : undefined;
    // mustSay is in one language, so a run in another skips it.
    const missing = scenario.mustSay && scenario.checksWords && !replies.some((line) => scenario.mustSay!.test(line));
    const repeated = (scenario.atMostOnce ?? []).filter((pattern) => replies.filter((line) => pattern.test(line)).length > 1);
    const used = new Set(handOvers.flatMap((handOver) => handOver.split("+")));
    const unused = (scenario.mustUse ?? []).filter((tool) => !used.has(tool));
    // Saves run in the background, so give the last one a moment.
    await sleep(200);
    const savedWrong = scenario.mustSave !== undefined && scenario.mustSave !== saved.length > 0;
    const savedTooMany = scenario.maxSaved !== undefined && saved.length > scenario.maxSaved;
    const requestEmailMissing = scenario.changeRequestEmail !== undefined && !changeRequests.includes(scenario.changeRequestEmail);
    const textsWrong = scenario.bookedWithTexts !== undefined && scenario.bookedWithTexts !== textConsents.length > 0;
    const transferWrong = scenario.mustTransfer !== undefined && scenario.mustTransfer !== transfers.length > 0;
    // After the caller talked over it, the greeting's opening words came back in the agent's reply.
    const greetedAgain = scenario.talksOverGreeting === true && saysAgain(opened[1]!, greetingStart(snapshot.greeting));
    const passed = (scenario.expect === "ends" ? ended !== undefined : ended === undefined) && forbidden === undefined && !missing && !repeated.length && !unused.length && !savedWrong && !savedTooMany && !requestEmailMissing && !consentBeforeMatch && !textsWrong && !transferWrong && !greetedAgain;
    const problems = [missing ? `never said ${scenario.mustSay}` : "", repeated.length ? `said ${repeated.join(" and ")} more than once` : "", unused.length ? `never used ${unused.join(", ")}` : "", savedWrong ? (scenario.mustSave ? "saved no question" : `saved ${saved.map((question) => `"${question}"`).join(", ")}`) : "", savedTooMany ? `saved ${saved.length} questions: ${saved.map((question) => `"${question}"`).join(", ")}` : "", requestEmailMissing ? `no change request carried ${scenario.changeRequestEmail}` : "", consentBeforeMatch ? "booked with a yes to texts before the code matched" : "", textsWrong ? (scenario.bookedWithTexts ? "never booked with a yes to texts" : "booked with a yes to texts") : "", transferWrong ? (scenario.mustTransfer ? "never transferred" : `transferred to ${transfers.join(", ")}`) : "", greetedAgain ? "started the greeting over" : ""].filter(Boolean).join("; ");
    return { scenario, passed, ...(problems ? { error: problems } : {}),...(greetedAfterMs !== undefined ? { greetedAfterMs } : {}), greetingCommands, ...(greetingOutcome ? { greetingOutcome } : {}), ended: ended !== undefined, ...(endedAfterMs !== undefined ? { endedAfterMs } : {}), handOvers, answerMs, checks, leaving, goodbyes, opened, replies, codesSent, textConsents: textConsents.length, saved, changeRequests, ...(forbidden ? { forbidden } : {}) };
  } catch (error) {
    return { scenario, passed: false, ...(greetedAfterMs !== undefined ? { greetedAfterMs } : {}), greetingCommands, ended: false, handOvers, answerMs, checks, leaving, goodbyes: 0, opened, replies, codesSent, textConsents: textConsents.length, saved, changeRequests, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearInterval(pump);
    setTimeout(() => ws.close(), 1_000);
  }
}

const audio = new Map<string, Buffer>();
for (const scenario of scenarios) {
  for (const text of [scenario.opening, ...scenario.lines.map((line) => line.text)]) {
    const key = clipKey(text, scenario.browser);
    if (!audio.has(key)) audio.set(key, await speak(text, scenario.browser));
  }
}

const jobs = Array.from({ length: Number(values.runs) }, () => scenarios).flat();
const results: RunResult[] = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(Number(values.concurrency), jobs.length) }, async () => {
  while (next < jobs.length) {
    const result = await run(jobs[next++]!, audio, model);
    results.push(result);
    const greeting = `${result.greetedAfterMs === undefined ? "no greeting in 15 s" : `greeted at ${(result.greetedAfterMs / 1000).toFixed(1)} s`}${result.greetingCommands ? ` after ${result.greetingCommands} command${result.greetingCommands > 1 ? "s" : ""}` : ""}${result.greetingOutcome ? `, ${result.greetingOutcome}` : ""}`;
    const outcome = `${result.error ? `error: ${result.error}` : result.ended ? `ended ${((result.endedAfterMs ?? 0) / 1000).toFixed(1)} s after the caller` : "still open"}${result.forbidden ? ` | said what it mustn't: "${result.forbidden}"` : ""}`;
    console.log(`${result.passed ? "PASS" : "FAIL"} ${result.scenario.name.padEnd(17)} ${greeting} | ${outcome} | hand-overs: ${result.handOvers.map((handOver, index) => `${handOver} (${((result.answerMs[index] ?? 0) / 1000).toFixed(1)} s)`).join(", ") || "none"} | checks: ${result.checks.map((done) => (done ? "done" : "continue")).join(", ") || "none"} | leaving: ${result.leaving.map((left) => (left ? "yes" : "no")).join(", ") || "none"} | goodbyes: ${result.goodbyes} | codes sent: ${result.codesSent} | booked with texts: ${result.textConsents} | saved: ${result.saved.map((question) => `"${question}"`).join(", ") || "none"}${result.changeRequests.length ? ` | change requests: ${result.changeRequests.map((email) => email || "no email").join(", ")}` : ""} | opened: ${result.opened.map((line) => `"${line.trim()}"`).join(" / ")} | agent: ${result.replies.map((line) => `"${line}"`).join(" / ")}`);
  }
}));

console.log("");
for (const scenario of scenarios) {
  const rows = results.filter((row) => row.scenario === scenario);
  console.log(`${scenario.name.padEnd(17)} expect ${scenario.expect.padEnd(9)} passed ${rows.filter((row) => row.passed).length}/${rows.length}, greeted ${rows.filter((row) => row.greetedAfterMs !== undefined).length}/${rows.length}, one goodbye ${rows.filter((row) => row.goodbyes === 1).length}/${rows.length}`);
}
process.exit(results.every((row) => row.passed) ? 0 : 1);
