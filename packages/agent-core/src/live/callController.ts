import type { LiveCallEnd } from "@lobbystack/domain";
import { CONTACT_PASSCODE_MAX_LENGTH, CONTACT_PASSCODE_MIN_LENGTH } from "@lobbystack/shared";
import { NoObjectGeneratedError, type LanguageModelUsage } from "ai";
import type OpenAI from "openai";
import type { DelegationCreatedEvent } from "openai/resources/live/live";
import { SidebandWS } from "openai/resources/live/sideband/ws";

import type { ConversationAgent } from "../agent";
import { toolUse } from "../capabilities";
import type { KeypadPasscodeCheck, KeypadPasscodeOutcome } from "../tools";
import { callerLanguage } from "./callerLanguage";
import { CALL_ENDING, directToolAnswer, fitToAppend, type DirectAnswerStep } from "./directAnswer";
import { greetingCommand, returnedTransferCommand } from "./greeting";
import { LiveLatencyTracker, type LiveCallLatency } from "./latency";
import { composeLiveAnswer, readLiveReply, withMessageOfferNote, type LiveReply } from "./messageOffer";
import { RecentEventIds } from "./sidebandEvents";

// Times are on the session timeline. interrupted marks an agent turn the
// caller started speaking over.
type Turn = { role: "caller" | "agent"; text: string; startMs: number; endMs: number; interrupted?: boolean };

/**
 * What happened to the question a structured answer said the business's
 * information doesn't answer: there was none, it was saved for the team, or
 * it was dropped because no search ran in the request or the last one failed.
 */
export type UnansweredQuestionOutcome = "none" | "saved" | "dropped_no_search" | "dropped_search_unavailable";

export type DelegationTiming = {
  delegationId: string;
  offsetMs: number;
  transcriptWaitMs: number;
  /** Time spent waiting for an earlier request on the call to finish first. */
  queueMs: number;
  agentMs: number;
  totalMs: number;
  tools: string[];
  /** Model calls the agent made. A direct tool answer saves the last one. */
  modelSteps: number;
  /** The answer came straight from a tool result, with no model step to phrase it. */
  directAnswer: boolean;
  /** How long each step took, a model call plus the tools it called, in order. */
  stepMs: number[];
  /** Time spent running tools across all steps. The rest of agentMs is the model. */
  toolMs: number;
  answer: string;
  failed: boolean;
  /** The caller made a newer request before this one finished, so its result wasn't spoken. */
  superseded: boolean;
  /** The agent ended the call, so the result went to GPT-Live as silent background. */
  endedCall: boolean;
  unansweredQuestion: UnansweredQuestionOutcome;
  /** Tokens across the agent's model steps, when the generation finished. */
  usage?: LanguageModelUsage;
};

export type LiveCallSummary = {
  sessionId: string;
  sessionModel?: string;
  durationMs: number;
  /**
   * Session length OpenAI bills for: the final usage from session.closed, or
   * the latest session.usage.updated when the session never confirmed it.
   */
  billedSeconds?: number;
  /** False when the connection ended before OpenAI sent session.closed. */
  usageConfirmed: boolean;
  delegations: DelegationTiming[];
  closeReason?: string;
  /**
   * Why the call ended: the first end the agent or a wrap-up asked for, less
   * a caller_finished the caller called off by talking on. A transfer whose
   * REFER went out outranks it until the transfer fails. Without either, the
   * session's close reason decides.
   */
  end: LiveCallEnd;
  /** What the caller heard: when the agent first spoke and the gap before each answer. */
  latency?: LiveCallLatency;
  /**
   * The undocumented output audio events the sideband reflected: how many,
   * where the first one started, and the timeline they covered. GPT-Live is
   * full duplex, so these can cover silence; this shows how much.
   */
  outputAudio: { deltas: number; firstStartMs?: number; coveredMs: number; payloadBytes: number };
  /**
   * The caller's audio as OpenAI received it and reflected it to the
   * sideband: how many chunks, how long they last, and how much of that was
   * loud enough to be speech. Coverage well short of the call's length means
   * audio stopped reaching GPT-Live, for example while the caller was silent.
   */
  inputAudio: { chunks: number; coveredMs: number; loudMs: number; payloadBytes: number };
  /**
   * The worker attached after the sideband's 3-second replay window, so it
   * missed session.started and the start of the conversation.
   */
  lateAttach: boolean;
  /** Where the first event with a timeline position started, in session milliseconds. */
  firstEventMs?: number;
};

/**
 * A finished stretch of speech by one side, numbered in call order.
 * startedAt and endedAt are wall-clock times, left out until the worker can
 * place the session timeline. interrupted marks an agent turn the caller
 * started speaking over.
 */
export type LiveCallTurn = { sequence: number; speaker: "caller" | "assistant"; text: string; startedAt?: Date; endedAt?: Date; interrupted: boolean };

export type LiveCallTimeout = "silence_timeout" | "duration_limit";
/** Why the worker ends a call that's still going: a timeout, or the worker restarting. */
export type LiveCallWrapUp = LiveCallTimeout | "service_restart";
/**
 * A transfer's progress: the REFER went out, OpenAI accepted it, the
 * destination answered, or the transfer failed and the call stays with the
 * agent.
 */
export type LiveCallTransferState = "referring" | "referred" | "completed" | "failed";

export type GreetingEvent = {
  /**
   * "spoken": the agent's voice was heard; attempt N means it followed
   * the Nth greeting command, and attempt 0 that it spoke before any. "sent",
   * "acknowledged" and "failed" track each command. Once the caller speaks,
   * "completed" means the greeting had played out before their words, and
   * "interrupted" that they spoke over it.
   */
  step: "sent" | "acknowledged" | "spoken" | "completed" | "interrupted" | "failed";
  attempt: number;
  /** What sent the command: the session starting, or a retry after an acknowledged command went unspoken. */
  trigger?: "start" | "retry";
  /** Milliseconds since the worker attached to the call. */
  sinceAttachMs: number;
  /**
   * Milliseconds of caller audio the sideband has reflected so far. Close to
   * sinceAttachMs (less the time before the session started) means audio
   * reaches GPT-Live while the caller is silent.
   */
  inputAudioMs: number;
  error?: string;
};

/** What the controller needs from the business. The worker may still be loading it when the call connects. */
export type LiveCallSetup = {
  agent: ConversationAgent;
  /**
   * The business greeting. The controller sends it to GPT-Live as soon as
   * the session starts, or on a browser call once the caller's audio
   * reaches the session.
   */
  greeting?: string;
  /**
   * Opens the call with a returned-transfer apology instead of the business
   * greeting, so a bounced call doesn't start over cold.
   */
  returnedTransferOpening?: boolean;
  /**
   * Whether a caller who spoke after the agent ended the call is only saying
   * goodbye (live/callerDone.ts), so the call still ends. Without it, any
   * words keep the call going.
   */
  callerDone?: (conversation: string, abortSignal: AbortSignal) => Promise<boolean>;
  /**
   * Whether the caller is leaving, when GPT-Live gave a short reply to their
   * turn and no request is running (live/callerDone.ts). Without it, a goodbye
   * GPT-Live answers itself leaves the call open until the silence timeout.
   */
  callerLeaving?: (conversation: string, abortSignal: AbortSignal) => Promise<boolean>;
  /**
   * The business takes PINs on the keypad, so key presses reach the transcript
   * as "[pressed a key]", without the key: a PIN typed before the agent
   * asks for it stays out of the transcript too.
   */
  maskKeypad?: boolean;
  /**
   * The language the call started in, named for a model. Each request's
   * answer is in the caller's language, which their own turns decide; this
   * one stands in until a turn shows it.
   */
  language?: string;
};

export type LiveCallControllerOptions = {
  client: OpenAI;
  sessionId: string;
  /** A phone call ends through OpenAI's SIP hangup; a browser call by closing the session. */
  phone: boolean;
  setup: LiveCallSetup | Promise<LiveCallSetup>;
  /** Hang up after this long without either side speaking, counted after the last check-in. */
  silenceTimeoutMs?: number;
  /** After this long without either side speaking, ask whether the caller is still there, up to twice before the silence timeout. */
  silenceCheckInMs?: number;
  /** The call ends by this long: the goodbye starts a little before it. */
  maxDurationMs?: number;
  /**
   * Asks for more minutes about a minute before the duration limit's goodbye,
   * and resolves to the milliseconds granted, which extend the limit. 0 ends
   * the asking, so the call ends at its limit.
   */
  topUp?: () => Promise<number>;
  /** Audio is flowing: the session started. */
  onStarted?: () => void;
  /** Each step of the greeting, for logs: sent, acknowledged, spoken or failed. */
  onGreeting?: (event: GreetingEvent) => void;
  onTurn?: (turn: LiveCallTurn) => void;
  onTimeout?: (reason: LiveCallTimeout) => void;
  /** Each step of a transfer started with transferAfterAnnouncement(). */
  onTransfer?: (state: LiveCallTransferState) => void;
  onDelegation?: (timing: DelegationTiming) => void;
  onClose?: (summary: LiveCallSummary) => void;
  /**
   * The session sent its first event other than an error, so it's alive. A
   * live session sends one right after the sideband connects: the replay of
   * the last 3 seconds, and output audio that flows even through silence.
   */
  onFirstEvent?: () => void;
  /**
   * When re-attaching to a call whose worker died: with no event by this long
   * after the connection opens, the session is taken as gone and the call ends
   * with the close reason "no_session_events". Until the session has sent an
   * event, the controller never hangs up on its own: the worker decides
   * whether the session is gone or the re-attach should be tried again.
   */
  firstEventTimeoutMs?: number;
  /**
   * The event IDs this session's controllers have handled. The worker passes
   * the session's own, so a controller it starts for a session again skips
   * the events the sideband replays. Defaults to this controller's alone.
   */
  handledEventIds?: RecentEventIds;
  /**
   * Opens the socket the controller listens and answers on, a sideband
   * attached to the session by default. scripts/voice/live-call-eval.ts passes
   * the WebSocket session it opened, since a sideband can't attach to one.
   */
  connect?: () => SidebandWS;
};

// The caller's last words can arrive just after the delegation event.
const TRANSCRIPT_WAIT_MS = 300;
// GPT-Live ignored session.instructions.append for greetings: on calls from
// October 3 to 8, 8 of 16 acknowledged commands went unspoken until the caller
// spoke, or for good. It spoke session.commentary.append within 0.7 seconds on
// 4 calls out of 4. On gpt-live-1.1 (voice eval, 2026-12-05), commentary
// greeted word for word on the first command in 44 runs of 44, median 0.7 s.
// OpenAI's verbatim form, instructions.append with "<say>", greeted in 10 of
// 10 but read the tags aloud in 2 and started at 1.3 s.
// After 4.5 seconds of silence the worker still sends the command again, up
// to this many commands in all.
const GREETING_RETRY_MS = 4_500;
const GREETING_COMMANDS = 3;
// With no speech this long after a greeting command that won't be retried,
// the greeting isn't coming, and silence counts from then.
const GREETING_SILENCE_WAIT_MS = 6_500;
// The caller's voice reaches the sideband before their transcript, so a
// greeting command waits while it's loud, for this long at most, and the
// transcript then stops it.
const GREETING_HOLD_MAX_MS = 3_000;
// OpenAI's WebRTC guide: the request that creates a browser session starts
// it, and the browser connects its audio only once it has OpenAI's answer.
// So session.started comes first, and a greeting sent then can start before
// the caller can hear it. The worker waits for the caller's audio to reach
// the session, which OpenAI reflects to the sideband, or this long.
const BROWSER_AUDIO_WAIT_MS = 2_500;
// Reflected audio is 16-bit PCM at 24 kHz. A chunk this loud is voice;
// silence on staging calls stayed far below it.
const VOICE_RMS = 400;
const SAMPLES_PER_MS = 24;
// Most answers take one or two seconds; past this the caller hears an update.
const STILL_WORKING_MS = 4_000;
// Requests run one at a time, so a stuck one would hold up every later one.
// Past this it's abandoned and the caller hears that it couldn't be completed.
const DELEGATION_TIMEOUT_MS = 30_000;
// Past the sideband's 3-second replay window, session.started can't arrive.
const LATE_ATTACH_MS = 3_500;
// An attach can fail at OpenAI's edge, for example with a 504, while the
// session itself is fine. The SDK retries it after about 250 ms, 500 ms and
// 1 second, but only until the session sends its first event: a new
// connection replays the last 3 seconds, so a retry mid-call could answer the
// same request twice.
const ATTACH_RETRY = { maxRetries: 3, initialDelay: 250, maxDelay: 1_000 };
// After session.close or a hangup, how long to wait for session.closed.
const FINALIZE_TIMEOUT_MS = 15_000;
// Ending the call waits for the goodbye: for it to start, then for its audio to finish.
const GOODBYE_START_MS = 4_000;
const GOODBYE_MAX_MS = 15_000;
const GOODBYE_QUIET_MS = 1_000;
const GOODBYE_POLL_MS = 200;
// A caller who is done is hung up on once the agent's goodbye has
// played and both sides have been quiet this long, so they can still say
// "oh, wait". Speech still coming holds it, up to the second bound.
const CALLER_DONE_QUIET_MS = 2_000;
const CALLER_DONE_MAX_MS = 20_000;
// A caller who spoke after the call was ended is checked once they've paused this long.
const CALLER_CHECK_QUIET_MS = 800;
// A goodbye GPT-Live answered without handing the call over: a short reply
// that isn't a question, once both sides have been quiet this long.
const MISSED_GOODBYE_QUIET_MS = 1_500;
const MISSED_GOODBYE_MAX_WORDS = 12;
// Vietnamese writes each syllable apart, so a short goodbye there splits into
// about twice the words. These letters appear in no other caller language.
const VIETNAMESE_LETTERS = /[ơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i;

// A spoken word has a letter or a digit, so a "?" set apart, as French
// writes it, or a spaced dash isn't one.
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** How many words a reply has, with Vietnamese syllables counted in pairs. */
function spokenWordCount(text: string): number {
  const words = text.split(/\s+/).filter((token) => WORD_CHARACTER.test(token)).length;
  return VIETNAMESE_LETTERS.test(text) ? Math.ceil(words / 2) : words;
}
// GPT-Live's reply wasn't sure to be the last word, so the caller gets longer
// to say more than after a hand-over. With 2 seconds, it hung up on "oh wait".
const MISSED_GOODBYE_HANGUP_QUIET_MS = 3_500;
// A wrap-up's goodbye counts from OpenAI's acknowledgment of the command, or
// from the request when no acknowledgment arrives by this long.
const WRAP_UP_ACK_WAIT_MS = 2_000;
/** The longest a wrap-up takes: waiting for the goodbye, then for session.closed. */
export const WRAP_UP_MAX_MS = GOODBYE_MAX_MS + FINALIZE_TIMEOUT_MS;
// The duration limit's goodbye starts this long before the limit, so it fits
// inside the minutes the call reserved. A call that reserved under a minute
// gets half its length to talk instead.
const DURATION_WRAP_UP_LEAD_MS = 30_000;
// A call that can top up its minutes asks this long before the limit's
// goodbye, and asks again this often after a failure until the goodbye starts.
const TOP_UP_LEAD_MS = 60_000;
const TOP_UP_RETRY_MS = 10_000;
// An accepted REFER ends OpenAI's leg, so session.closed follows. Twilio
// closes it only 32 seconds after the destination answers, because OpenAI
// doesn't hang up on Twilio's NOTIFY, and the destination may ring first.
// A caller still on the session this long after it means the transfer didn't happen.
const TRANSFER_OUTCOME_MS = 70_000;
// Actions the next request sees, newest last.
const MAX_REMEMBERED_ACTIONS = 10;
// The saved questions each request sees, and the length of each, which is
// what the list of unanswered questions keeps of one.
const MAX_SAVED_QUESTIONS = 10;
const MAX_SAVED_QUESTION_CHARS = 300;
// A PIN typed on the keypad ends at the pound key, at the longest PIN length,
// or this long after the last key once it's as long as the shortest PIN.
const PASSCODE_KEY_GAP_MS = 6_000;
// With no key for this long, the keypad stops taking a PIN.
const PASSCODE_IDLE_MS = 60_000;

// The facts GPT-Live receives when a request fails. Its instructions say what to do then.
const FAILED_ANSWER = "The backend couldn't complete this request.";
const CALLER_SPOKE_AGAIN = "The caller spoke again before the call ended, so reply to what they said.";
const GREETING_INTERRUPTED = "The caller spoke before the greeting finished. Reply to what they said, and don't start the greeting over.";
const STILL_WORKING = "Still checking. This is taking a few more seconds.";
// Commands for GPT-Live when the call has to end, or a transfer didn't go through.
const WRAP_UP: Record<LiveCallWrapUp, string> = {
  silence_timeout: "The caller hasn't answered, so the call is ending now. In the language of the conversation, tell them briefly that you haven't heard back so you're ending the call, invite them to call again if they need anything, and say goodbye.",
  duration_limit: "The call has reached its time limit and is ending now. In the language of the conversation, tell the caller briefly, apologize, invite them to call back if they need more help, and say goodbye.",
  service_restart: "The phone service is restarting, so the call has to end now. In the language of the conversation, apologize briefly, ask the caller to call back in a minute, and say goodbye.",
};
/**
 * Production's silence timing: after this long without speech, GPT-Live asks
 * whether the caller is still there, twice, and the silence timeout then runs
 * from the second check-in. The worker and the voice eval both use them.
 */
export const SILENCE_CHECK_IN_MS = 8_000;
export const SILENCE_TIMEOUT_MS = 8_000;
// GPT-Live can start speaking an answer long after the worker sends it: on a
// call on December 2 it started 25 to 38 seconds later, and a check-in landed
// on top of it. Silence doesn't count while an answer waits to be spoken, up
// to this long after it was sent. That covers the slowest start seen, and a
// lost answer still gets its check-in, though a caller left waiting that long
// usually speaks up first and GPT-Live replies to them.
const UNSPOKEN_ANSWER_WAIT_MS = 40_000;
// Commands for GPT-Live when nobody has spoken for silenceCheckInMs, in order.
const SILENCE_CHECK_INS = [
  "Nobody has spoken for a few seconds. In the language of the conversation, briefly ask whether the caller is still there.",
  "The caller still hasn't answered. In the language of the conversation, briefly ask once more whether they're still there or need anything else.",
];
const TRANSFER_FAILED ="The transfer to a person didn't go through. In the language of the conversation, tell the caller briefly and offer to take a message so the team can call them back.";

// What GPT-Live hears once the caller has typed a PIN, since it never hears key presses.
function passcodeCommand(outcome: KeypadPasscodeOutcome): string {
  if (outcome.status === "accepted") return "The caller typed their PIN on the keypad and it was accepted. In the language of the conversation, tell them briefly, then ask whether to go ahead with the change they asked for.";
  if (outcome.status === "retry") {
    const left = outcome.attemptsLeft;
    return `The PIN the caller typed on the keypad didn't match${left ? `, and they have ${left} more ${left === 1 ? "try" : "tries"}` : ""}. In the language of the conversation, tell them briefly and ask them to type it again, then press the pound key.`;
  }
  return ["The PIN the caller typed on the keypad wasn't accepted.", outcome.reason ?? "", "In the language of the conversation, tell them briefly and offer to pass their request to the team."].filter(Boolean).join(" ");
}

type PendingAppend = { kind: "greeting" | "answer" | "update" | "wrap_up"; delegationId?: string };
// A hangup waiting for the caller to be done. afterMs is where the request
// that ended the call was made on the session timeline: the caller speaking
// after it holds the hangup until a check says whether they're only saying
// goodbye, or cancels it when there's no check.
type PendingHangup = { afterMs: number; requestedAt: number; callerSpoke?: boolean; checking?: boolean; replied?: boolean };
// The close reason when another worker took the call over.
const DETACHED = "detached";
/** The ends the agent can ask for with its endCall tool. */
type AgentEnd = Extract<LiveCallEnd, "caller_finished" | "spam" | "abuse">;
type StepLike = DirectAnswerStep & { toolResults: Array<{ toolName: string; output: unknown }> };

/** How many samples a base64 chunk of 16-bit PCM holds, and whether it's loud enough to be speech. */
function measurePcm(base64: string): { samples: number; voice: boolean } {
  const bytes = Buffer.from(base64, "base64");
  const samples = Math.floor(bytes.length / 2);
  if (!samples) return { samples, voice: false };
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = bytes.readInt16LE(index * 2);
    sum += sample * sample;
  }
  return { samples, voice: Math.sqrt(sum / samples) >= VOICE_RMS };
}

/** Whether a base64 chunk of 16-bit PCM is loud enough to be speech. */
export function isVoice(base64: string): boolean {
  return measurePcm(base64).voice;
}

function succeeded(output: unknown): boolean {
  return typeof output === "object" && output !== null && (output as { ok?: unknown }).ok !== false;
}

// A saved message counts as the one offer, so the caller isn't asked again.
function tookMessage(steps: StepLike[]): boolean {
  return steps.some((step) => step.toolResults.some((result) => result.toolName === "takeMessage" && succeeded(result.output)));
}

// result.output throws when the agent returned no structured answer, such as
// when the loop stopped on a direct tool answer.
function structuredOutput(result: { output: unknown }): unknown {
  try {
    return result.output;
  } catch {
    return undefined;
  }
}

// A reply the SDK couldn't read as the structured answer: plain sentences, or
// the answer's JSON in a form the SDK didn't parse, such as in a code fence.
// Broken JSON reads as no reply.
function unstructuredReply(error: unknown): LiveReply {
  if (!NoObjectGeneratedError.isInstance(error) || typeof error.text !== "string") return undefined;
  return readLiveReply(undefined, error.text);
}

/**
 * The question a structured answer says the business's information doesn't
 * answer, and whether to save it for the team. Only after a search in the
 * same request: with no search, the answer judged from the profile alone, as
 * on a call that said Teams forwarding wasn't covered when the Help Center
 * covers it. A search that found nothing saves nothing on a call (see
 * createAgentTools), so the answer decides: one that answers from the profile
 * leaves the field empty. A last search that failed says nothing about what
 * the business's information covers, unless an earlier one found nothing.
 *
 * With no structured answer, nothing judged the search: the request ended on
 * a saved message or another direct tool answer, failed, or the caller hung
 * up first. A search that found nothing then saves its query, as it does in a
 * chat, so the gap isn't lost.
 */
function unansweredQuestion(reply: LiveReply, steps: StepLike[]): { outcome: UnansweredQuestionOutcome; question?: string } {
  const searches = steps.flatMap((step) => step.toolResults as Array<{ toolName: string; input?: unknown; output: unknown }>)
    .filter((result) => result.toolName === "searchKnowledge")
    .map((result) => ({ outcome: (result.output as { outcome?: unknown } | null | undefined)?.outcome, query: (result.input as { query?: unknown } | null | undefined)?.query }));
  if (typeof reply !== "object") {
    const query = searches.find((search) => search.outcome === "empty" && typeof search.query === "string" && search.query.trim())?.query as string | undefined;
    return query ? { outcome: "saved", question: query.trim() } : { outcome: "none" };
  }
  if (!reply.unansweredQuestion?.trim()) return { outcome: "none" };
  if (!searches.length) return { outcome: "dropped_no_search" };
  if (searches.at(-1)!.outcome === "unavailable" && !searches.some((search) => search.outcome === "empty")) return { outcome: "dropped_search_unavailable" };
  return { outcome: "saved", question: reply.unansweredQuestion.trim() };
}

function endsCall(steps: StepLike[]): boolean {
  return steps.some((step) => step.toolResults.some((result) => result.toolName === "endCall" && succeeded(result.output)));
}

// A transfer that started goes ahead whatever the caller said since.
function startedTransfer(steps: StepLike[]): boolean {
  return steps.some((step) => step.toolResults.some((result) => result.toolName === "transferCall" && (result.output as { transferring?: unknown } | null)?.transferring === true));
}

// Why a call nobody ended on purpose ended, from the session's close reason.
function endFromCloseReason(reason: string | undefined): LiveCallEnd {
  switch (reason) {
    case "close_requested": return "caller_finished";
    case "remote_hangup": return "caller_hung_up";
    case "expired": return "session_expired";
    case "content": return "content_blocked";
    default: return "connection_lost";
  }
}

/**
 * Holds the sideband connection for one GPT-Live session for the whole call and
 * answers every delegation with the agent.
 */
export class LiveCallController {
  private readonly startedAt = Date.now();
  private readonly attachedAt = performance.now();
  private readonly turns: Turn[] = [];
  private readonly delegations: DelegationTiming[] = [];
  private readonly abort = new AbortController();
  private readonly latency = new LiveLatencyTracker();
  private readonly ready: Promise<LiveCallSetup>;
  private socket: SidebandWS | undefined;
  private transcriptWaiters: Array<{ offsetMs: number; resolve: () => void }> = [];
  private emittedTurns = 0;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  // Silence counts once someone has spoken or no greeting is coming, so a
  // caller isn't asked whether they're still there before they've heard anything.
  private silenceArmed = false;
  private durationTimer: ReturnType<typeof setTimeout> | undefined;
  // The wait before the first greeting command: a late phone attach, or a
  // browser caller's audio. Then a retry, or a command held while the caller is loud.
  private firstGreetingTimer: ReturnType<typeof setTimeout> | undefined;
  private greetingRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private greetingGiveUpTimer: ReturnType<typeof setTimeout> | undefined;
  private finalizeTimer: ReturnType<typeof setTimeout> | undefined;
  private firstEventTimer: ReturnType<typeof setTimeout> | undefined;
  private transferTimer: ReturnType<typeof setTimeout> | undefined;
  private topUpTimer: ReturnType<typeof setTimeout> | undefined;
  // Milliseconds top-ups added to the duration limit, and when, in Date.now()
  // time, the limit's goodbye starts.
  private grantedMs = 0;
  private durationWrapUpAt = 0;
  // When OpenAI acknowledged the wrap-up command, in performance.now() time.
  private wrapUpAckedAt: number | undefined;
  private started = false;
  // The session has sent this sideband an event, so a dropped connection is no
  // longer retried.
  private sessionEventSeen = false;
  private sessionAlive = false;
  private readonly handledEventIds: RecentEventIds;
  // Events whose event_id this controller took as new. The SDK hands one
  // event object to its "event" listener and then to its type's listener.
  private readonly freshEvents = new WeakSet<object>();
  private replayedEvents = 0;
  private greetingAttempts = 0;
  private greetingStarted = false;
  // A browser call's greeting waits for the caller's audio. See BROWSER_AUDIO_WAIT_MS.
  private awaitingCallerAudio = false;
  // The agent has started speaking. Whether the greeting then played out,
  // was cut short by the caller, or came after the caller spoke first.
  private greetingSpoken = false;
  private greetingOutcome: "completed" | "interrupted" | "after_caller" | undefined;
  // How many words the greeting command asked for.
  private greetingWords = 0;
  private readonly pendingAppends = new Map<string, PendingAppend>();
  // Delegations run one at a time in arrival order. A newer request supersedes
  // an unfinished older one: its result goes to GPT-Live as background facts
  // and to the next request, rather than being spoken over the newer answer.
  private delegationQueue: Promise<void> = Promise.resolve();
  private latestRevision = 0;
  private runningDelegations = 0;
  // Check-ins sent since the caller last spoke, and on the whole call.
  private silenceCheckIns = 0;
  private checkInsSent = 0;
  private unheardResults: string[] = [];
  // Set once a message was offered, turned down or taken on this call; after
  // that a backend answer reaches GPT-Live without a new offer (see messageOffer.ts).
  private messageOffered = false;
  private readonly completedActions: string[] = [];
  private latestLookup: string | undefined;
  // Questions this call saved for the team. Each request decides its own, so
  // a caller who asked again in other words put a second row on the list.
  private readonly savedQuestions: string[] = [];
  // A PIN the caller is typing on the keypad, and the latest check's result,
  // which the next request sees.
  private passcode: { check: KeypadPasscodeCheck; digits: string; checking: boolean; timer?: ReturnType<typeof setTimeout> } | undefined;
  private passcodeChecks = 0;
  private latestPasscode: string | undefined;
  private maskKeypad = false;
  // The session timeline, to tell when the agent's audio has played out.
  private timelineOrigin: number | undefined;
  // The agent's speech, from output transcript text: where it ends on
  // the session timeline, and when its latest words arrived.
  private lastSpeechEndMs = 0;
  private lastSpeechAt = Number.NEGATIVE_INFINITY;
  private readonly outputAudio: LiveCallSummary["outputAudio"] = { deltas: 0, coveredMs: 0, payloadBytes: 0 };
  private readonly inputAudio = { chunks: 0, samples: 0, loudSamples: 0, payloadBytes: 0 };
  private lastAnswerSentAt: number | undefined;
  // When the caller last spoke, in performance.now() time, and where their
  // latest words started on the session timeline.
  private lastCallerAt = Number.NEGATIVE_INFINITY;
  private lastCallerStartMs = Number.NEGATIVE_INFINITY;
  // When the caller's audio was last loud enough to be speech.
  private lastCallerVoiceAt = Number.NEGATIVE_INFINITY;
  // The request the agent is answering now. Requests run one at a time.
  private answering: { offsetMs: number; revision: number } | undefined;
  private pendingHangup: PendingHangup | undefined;
  // The caller's words last asked about, and the timer that asks once both sides are quiet.
  private missedGoodbyeCheckedMs = Number.NEGATIVE_INFINITY;
  private missedGoodbyeTimer: ReturnType<typeof setTimeout> | undefined;
  // The caller kept the call going after the last request that ended it.
  private hangupCancelled = false;
  private callerDone: LiveCallSetup["callerDone"];
  private callerLeaving: LiveCallSetup["callerLeaving"];
  private ending = false;
  // Why the call is ending, from the first end that was asked for. See LiveCallSummary.end.
  private endReason: LiveCallEnd | undefined;
  // A transfer in progress: waiting for the announcement to play, waiting for
  // OpenAI to accept the REFER, or referred and waiting for the outcome.
  private transfer: "announcing" | "referring" | "referred" | undefined;
  // The REFER went out and the transfer hasn't failed, so the call counts as
  // transferred even when session.closed beats OpenAI's answer.
  private transferred = false;
  private lateAttach = false;
  private firstEventMs: number | undefined;
  private latestUsageSeconds: number | undefined;
  private sessionModel: string | undefined;
  private finished = false;
  private resolveFinished!: () => void;
  private readonly whenFinished = new Promise<void>((resolve) => { this.resolveFinished = resolve; });

  constructor(private readonly options: LiveCallControllerOptions) {
    this.handledEventIds = options.handledEventIds ?? new RecentEventIds();
    this.ready = Promise.resolve(options.setup);
    // A failed setup ends the call; the worker reports it.
    this.ready.then((setup) => {
      this.callerDone = setup.callerDone;
      this.callerLeaving = setup.callerLeaving;
      this.maskKeypad = setup.maskKeypad === true;
    }, () => this.endSession());
  }

  start(): void {
    const socket = this.options.connect?.() ?? new SidebandWS(this.options.client, { session_id: this.options.sessionId, graceful_close: true }, { reconnect: { ...ATTACH_RETRY, onReconnecting: (event) => this.retryAttach(event) } });
    this.socket = socket;
    // Events OpenAI sends to sidebands that the SDK's sideband types leave out.
    const untyped = socket as unknown as { on<T>(type: string, listener: (event: T) => void): void };
    // Every listener that acts on an event skips one replayed after an attach.
    const onFresh = <T>(type: string, listener: (event: T) => void) => untyped.on<T>(type, (event) => { if (this.fresh(event)) listener(event); });
    const on = onFresh as unknown as SidebandWS["on"];
    socket.on("event", (event) => {
      // Sorted here first; a replayed event still shows the session is alive.
      this.fresh(event);
      this.sessionEventSeen = true;
      // An ended session can still answer with an error, so only other events show it's alive.
      if (event.type !== "error" && !this.sessionAlive) {
        this.sessionAlive = true;
        clearTimeout(this.firstEventTimer);
        this.options.onFirstEvent?.();
      }
      this.observeAttach(event as { start_ms?: unknown; offset_ms?: unknown });
    });
    on("session.input_transcript.delta", (event) => {
      this.observeTimeline(event.end_ms);
      this.measure(() => this.latency.callerTranscript(event.start_ms, event.end_ms));
      this.appendTranscript("caller", event.delta, event.end_ms, event.start_ms);
      this.watchForMissedGoodbye();
    });
    // OpenAI's guide: transcript events arrive for intervals that contain
    // text, so words in session.output_transcript.delta are the evidence that
    // the agent is speaking.
    on("session.output_transcript.delta", (event) => {
      if (event.delta.trim()) this.heardSpeech(event.end_ms);
      this.measure(() => this.latency.agentTranscript(event.start_ms, event.end_ms));
      this.appendTranscript("agent", event.delta, event.end_ms, event.start_ms);
      this.watchForMissedGoodbye();
    });
    // OpenAI reflects output audio to the sideband with timeline offsets, but
    // the SDK's sideband event types leave it out. GPT-Live is full duplex, so
    // the events run through silence too: only a loud chunk counts as speech.
    onFresh<{ delta?: unknown; start_ms?: number; end_ms?: number }>("session.output_audio.delta", (event) => {
      this.outputAudio.deltas += 1;
      if (typeof event.start_ms === "number") {
        this.outputAudio.firstStartMs ??= event.start_ms;
        if (typeof event.end_ms === "number") this.outputAudio.coveredMs += Math.max(0, event.end_ms - event.start_ms);
      }
      if (typeof event.delta === "string") this.outputAudio.payloadBytes += event.delta.length;
      // The events cover silence too, so only a loud chunk counts as speech.
      if (typeof event.delta === "string" && isVoice(event.delta)) this.heardSpeech(event.end_ms);
    });
    // OpenAI's server-controls guide: the sideband also receives the caller's
    // audio as OpenAI received it, with no timeline position. The worker
    // measures it, to show whether audio reaches GPT-Live while the caller is
    // silent, and a hangup waits for loud audio, since it precedes the
    // caller's transcript.
    onFresh<{ audio?: unknown }>("session.input_audio.append", (event) => {
      if (typeof event.audio !== "string") return;
      const chunk = measurePcm(event.audio);
      this.inputAudio.chunks += 1;
      this.inputAudio.samples += chunk.samples;
      this.inputAudio.payloadBytes += event.audio.length;
      if (this.awaitingCallerAudio) this.sendFirstGreeting();
      if (!chunk.voice) return;
      this.inputAudio.loudSamples += chunk.samples;
      this.lastCallerVoiceAt = performance.now();
    });
    // A keypad press reaches only the sideband, with no timeline position. It
    // counts as caller input, so the next request's agent sees it, unless it's
    // part of a PIN: then only its check sees it.
    onFresh<{ event?: unknown }>("transport.dtmf.received", (event) => {
      if (typeof event.event !== "string" || !event.event) return;
      this.silenceArmed = true;
      if (this.passcode) {
        this.passcodeKey(this.passcode, event.event);
        return;
      }
      const now = this.timelineNow();
      this.appendTranscript("caller", this.maskKeypad ? " [pressed a key]" : ` [pressed ${event.event}]`, now, now, true);
    });
    // OpenAI documents these for outbound SIP legs. A REFER makes the carrier
    // dial one, so after a REFER they report whether the destination answered.
    onFresh("transport.answered", () => this.transferAnswered());
    onFresh<{ error?: { code?: string; message?: string } }>("transport.failed", (event) => this.transferFailed(event.error?.message || event.error?.code || "transport.failed"));
    on("session.delegation.created", (event) => void this.handleDelegation(event));
    on("session.usage.updated", (event) => { this.latestUsageSeconds = event.usage.seconds; });
    on("session.closed", (event) => {
      this.sessionModel = event.session?.model ?? this.sessionModel;
      this.finish(event.reason ?? undefined, event.usage?.seconds, true);
    });
    on("session.instructions.appended", (event) => this.acknowledge(event.client_event_id));
    on("session.commentary.appended", (event) => this.acknowledge(event.client_event_id));
    on("session.thinking.appended", (event) => this.acknowledge(event.client_event_id));
    // The SDK raises an error event as an Error that carries the event.
    socket.on("error", (error) => { if (this.fresh((error as { error?: unknown }).error)) this.handleError(error); });
    // The connection ended before session.closed: final usage is unconfirmed.
    socket.on("close", () => this.finish("sideband_closed"));
    // The worker sends the greeting command as soon as the session starts,
    // and again after each one that goes unspoken. A greeting in the session's
    // starting history went unspoken on about 4 calls in 10 from October 3 to
    // 8, and left the first seconds silent. The sideband replays the last 3
    // seconds of events, so an attach within 3 seconds still sees
    // session.started; a later phone attach greets on its own timer.
    on("session.started", (event) => {
      this.sessionModel = event.session?.model ?? this.sessionModel;
      if (this.started) return;
      this.started = true;
      clearTimeout(this.firstGreetingTimer);
      this.greetOnceCallerCanHear();
      this.options.onStarted?.();
    });
    // A phone call's session starts before the worker attaches, so an attach
    // past the replay window never sees session.started. A browser call's
    // session starts after the attach, so it always does.
    const lateAttach = () => {
      // A retried attach can see session.started before it reports the reconnect.
      if (!this.options.phone || this.started) return;
      clearTimeout(this.firstGreetingTimer);
      this.firstGreetingTimer = setTimeout(() => {
        if (this.started) return;
        this.lateAttach = true;
        this.sendFirstGreeting();
      }, LATE_ATTACH_MS);
    };
    // A re-attach's wait for the first event runs from when the connection
    // opens, so a slow connection isn't taken for a silent session.
    const awaitFirstEvent = () => {
      if (!this.options.firstEventTimeoutMs || this.sessionAlive) return;
      clearTimeout(this.firstEventTimer);
      this.firstEventTimer = setTimeout(() => { if (!this.sessionAlive) this.finish("no_session_events"); }, this.options.firstEventTimeoutMs);
    };
    const opened = () => {
      lateAttach();
      awaitFirstEvent();
    };
    (socket.socket as unknown as { on(type: "open", listener: () => void): void }).on("open", opened);
    // A retried attach opens on a new connection.
    socket.on("reconnected", opened);
    // A re-attach joins a call already under way, with no greeting to wait for.
    if (this.options.firstEventTimeoutMs !== undefined) this.armSilence();
    this.scheduleDurationLimit();
  }

  // The duration limit's goodbye starts a little before the limit, and a call
  // that can top up asks for more minutes a minute before that.
  private scheduleDurationLimit(): void {
    if (!this.options.maxDurationMs) return;
    const limitMs = this.options.maxDurationMs + this.grantedMs;
    this.durationWrapUpAt = this.startedAt + limitMs - Math.min(DURATION_WRAP_UP_LEAD_MS, limitMs / 2);
    clearTimeout(this.durationTimer);
    clearTimeout(this.topUpTimer);
    this.durationTimer = setTimeout(() => this.options.onTimeout?.("duration_limit"), this.durationWrapUpAt - Date.now());
    if (this.options.topUp) this.topUpTimer = setTimeout(() => void this.askForTopUp(), Math.max(0, this.durationWrapUpAt - TOP_UP_LEAD_MS - Date.now()));
  }

  // A grant moves the goodbye and the next ask. None leaves the goodbye where
  // it is. A failed ask is tried again until the goodbye starts.
  private async askForTopUp(): Promise<void> {
    if (this.ending || this.finished) return;
    let grantedMs: number;
    try {
      grantedMs = await this.options.topUp!();
    } catch (error) {
      console.error(`[live] ${this.options.sessionId} minute top-up failed`, error instanceof Error ? error.message : error);
      if (!this.ending && !this.finished && Date.now() + TOP_UP_RETRY_MS < this.durationWrapUpAt) this.topUpTimer = setTimeout(() => void this.askForTopUp(), TOP_UP_RETRY_MS);
      return;
    }
    if (!(grantedMs > 0) || this.ending || this.finished) return;
    this.grantedMs += grantedMs;
    this.scheduleDurationLimit();
  }

  /**
   * Whether to act on a sideband event: false for one whose event_id a
   * controller for this session already handled, which an attach replays
   * from the last 3 seconds. An event without an event_id, such as
   * reflected audio, is always new.
   */
  private fresh(event: unknown): boolean {
    if (event === null || typeof event !== "object") return true;
    const id = (event as { event_id?: unknown }).event_id;
    if (typeof id !== "string" || !id || this.freshEvents.has(event)) return true;
    if (this.handledEventIds.has(id)) {
      if (this.replayedEvents++ === 0) console.info(`[live] ${this.options.sessionId} skipped sideband events already handled`);
      return false;
    }
    this.handledEventIds.add(id);
    this.freshEvents.add(event);
    return true;
  }

  // The sideband replays only the last 3 seconds. Without session.started, a
  // first event this far into the session means the attach missed the start
  // of the conversation.
  private observeAttach(event: { start_ms?: unknown; offset_ms?: unknown }): void {
    if (this.firstEventMs !== undefined) return;
    const position = typeof event.start_ms === "number" ? event.start_ms : event.offset_ms;
    if (typeof position !== "number") return;
    this.firstEventMs = position;
    if (!this.started && position > LATE_ATTACH_MS) this.lateAttach = true;
  }

  // Retries an attach that failed before the session sent anything. After
  // that, a dropped sideband ends the call.
  private retryAttach(event: { attempt: number; maxAttempts: number; closeCode: number }): { abort: true } | undefined {
    if (this.sessionEventSeen) return { abort: true };
    console.warn(`[live] ${this.options.sessionId} sideband attach failed with close code ${event.closeCode}, retry ${event.attempt} of ${event.maxAttempts}`);
    return undefined;
  }

  private send(event: Parameters<SidebandWS["send"]>[0], pending?: PendingAppend): void {
    if (!this.socket || this.finished) return;
    const eventId = (event as { event_id?: string }).event_id;
    if (pending && eventId) this.pendingAppends.set(eventId, pending);
    this.socket.send(event);
  }

  private acknowledge(clientEventId: string | undefined): void {
    if (!clientEventId) return;
    const pending = this.pendingAppends.get(clientEventId);
    this.pendingAppends.delete(clientEventId);
    if (pending?.kind === "greeting") {
      this.reportGreeting("acknowledged");
      this.retryGreetingIfSilent();
    }
    if (pending?.kind === "wrap_up") this.wrapUpAckedAt = performance.now();
  }

  // The caller said something, so a greeting would talk over them.
  private callerSpoke(): boolean {
    return this.turns.some((turn) => turn.role === "caller" && turn.text.trim() !== "");
  }

  // OpenAI's guide: read error events alongside acknowledgments, and use
  // error.client_event_id to find the command that failed.
  private handleError(error: Error): void {
    const failed = (error as { error?: { client_event_id?: string; error?: { client_event_id?: string } } }).error;
    const clientEventId = failed?.client_event_id ?? failed?.error?.client_event_id;
    const pending = clientEventId ? this.pendingAppends.get(clientEventId) : undefined;
    if (clientEventId) this.pendingAppends.delete(clientEventId);
    console.error(`[live] ${this.options.sessionId} sideband error${clientEventId ? ` for ${clientEventId}` : ""}`, error.message);
    if (!pending) return;
    if (pending.kind === "greeting") {
      this.reportGreeting("failed", undefined, error.message);
      this.armSilence();
      return;
    }
    // A rejected answer leaves the caller in silence: send a short failure
    // instead, once. A rejected fallback isn't retried again.
    if (pending.kind === "answer" && pending.delegationId && !clientEventId!.endsWith("_fallback")) {
      this.send({ type: "session.commentary.append", delegation_id: pending.delegationId, content: FAILED_ANSWER, event_id: `${clientEventId}_fallback` }, { kind: "answer", delegationId: pending.delegationId });
    }
  }

  // The agent is audibly speaking: in its transcript, or in loud reflected audio.
  private heardSpeech(endMs: number | undefined): void {
    this.lastSpeechAt = performance.now();
    if (typeof endMs === "number") this.lastSpeechEndMs = Math.max(this.lastSpeechEndMs, endMs);
    this.greetingDone();
    this.resetSilenceTimer();
  }

  // A phone call's audio is up before its session starts. A browser call's
  // comes after, so its greeting waits for the caller's audio, as reflected
  // input, or BROWSER_AUDIO_WAIT_MS. A socket from `connect` carries the
  // session's audio itself, so it's up too.
  private greetOnceCallerCanHear(): void {
    if (this.options.phone || this.options.connect || this.inputAudio.chunks > 0) return this.sendFirstGreeting();
    this.awaitingCallerAudio = true;
    this.firstGreetingTimer = setTimeout(() => this.sendFirstGreeting(), BROWSER_AUDIO_WAIT_MS);
  }

  private sendFirstGreeting(): void {
    this.awaitingCallerAudio = false;
    if (this.greetingStarted) return;
    clearTimeout(this.firstGreetingTimer);
    this.greetingStarted = true;
    this.sendGreeting("start");
  }

  // GPT-Live acknowledged a greeting command. If no voice follows, the
  // command is sent again. A rejected or unacknowledged command isn't: the
  // session isn't taking commands, and OpenAI's guide says an acknowledgment
  // stays pending while the session timeline is stopped.
  private retryGreetingIfSilent(): void {
    if (this.greetingSpoken) return;
    // The last command went unspoken for as long as a retry would wait, so silence counts from then.
    if (this.greetingAttempts >= GREETING_COMMANDS) return this.giveUpOnGreetingAfter(GREETING_RETRY_MS);
    clearTimeout(this.greetingRetryTimer);
    clearTimeout(this.greetingGiveUpTimer);
    this.greetingRetryTimer = setTimeout(() => this.sendGreeting("retry"), GREETING_RETRY_MS);
  }

  // Without speech by then, no greeting is coming, so silence starts counting.
  private giveUpOnGreetingAfter(delayMs: number): void {
    clearTimeout(this.greetingGiveUpTimer);
    this.greetingGiveUpTimer = setTimeout(() => { if (!this.greetingSpoken) this.armSilence(); }, delayMs);
  }

  // Stops once either side has spoken or the call is ending, so a greeting
  // never talks over the caller or a goodbye.
  private sendGreeting(trigger: NonNullable<GreetingEvent["trigger"]>, heldSince?: number): void {
    const stopped = () => this.greetingSpoken || this.callerSpoke() || this.finished || this.ending || this.greetingAttempts >= GREETING_COMMANDS;
    if (stopped()) return;
    // The caller is audibly talking, and their words may be about to arrive.
    const now = performance.now();
    const quietInMs = this.lastCallerVoiceAt + CALLER_CHECK_QUIET_MS - now;
    if (quietInMs > 0 && now - (heldSince ?? now) < GREETING_HOLD_MAX_MS) {
      clearTimeout(this.greetingRetryTimer);
      this.greetingRetryTimer = setTimeout(() => this.sendGreeting(trigger, heldSince ?? now), quietInMs);
      return;
    }
    void this.ready.then((setup) => {
      const returnedTransfer = Boolean(setup.returnedTransferOpening);
      const greeting = setup.greeting?.trim();
      // An agent with no greeting waits for the caller, and silence counts from the start.
      if (!returnedTransfer && !greeting) return this.armSilence();
      if (stopped()) return;
      this.greetingAttempts += 1;
      this.greetingWords = returnedTransfer ? 20 : spokenWordCount(greeting!);
      const content = returnedTransfer ? returnedTransferCommand(setup.language ?? "English") : greetingCommand(greeting!);
      this.send({ type: "session.commentary.append", delegation_id: null, content, event_id: `greeting_${this.greetingAttempts}` }, { kind: "greeting" });
      this.reportGreeting("sent", trigger);
      // An acknowledgment moves this to the retry's wait. Without one, the session isn't taking commands.
      this.giveUpOnGreetingAfter(GREETING_SILENCE_WAIT_MS);
    }, () => undefined);
  }

  /** The agent started speaking, so the greeting worked or isn't needed, and silence counts from here. */
  private greetingDone(): void {
    if (this.greetingSpoken) return;
    this.greetingSpoken = true;
    clearTimeout(this.firstGreetingTimer);
    clearTimeout(this.greetingRetryTimer);
    clearTimeout(this.greetingGiveUpTimer);
    this.reportGreeting("spoken");
    this.armSilence();
  }

  /**
   * The caller's first words show how the greeting went. They cut it short
   * when they start before the agent's speech so far ends, or when the agent
   * has said fewer words than the greeting has: GPT-Live stops as soon as it
   * hears the caller, so its last word can end before their transcript
   * starts. A quiet note then keeps GPT-Live on the caller's words, so it
   * doesn't say the greeting again over them. On a call from November 26 to
   * 30, a greeting cut after its first word was followed by a second one.
   */
  private settleGreeting(callerStartMs: number): void {
    if (this.greetingOutcome || this.greetingAttempts === 0) return;
    if (!this.greetingSpoken) {
      // The caller spoke first, so the agent's reply may well greet them.
      this.greetingOutcome = "after_caller";
      return;
    }
    const agentWords = spokenWordCount(this.turns.filter((turn) => turn.role === "agent").map((turn) => turn.text).join(" "));
    if (callerStartMs >= this.lastSpeechEndMs && agentWords >= this.greetingWords) {
      this.greetingOutcome = "completed";
      this.reportGreeting("completed");
      return;
    }
    this.greetingOutcome = "interrupted";
    this.reportGreeting("interrupted");
    this.send({ type: "session.thinking.append", delegation_id: null, content: GREETING_INTERRUPTED, event_id: "caller_over_greeting" });
  }

  private reportGreeting(step: GreetingEvent["step"], trigger?: GreetingEvent["trigger"], error?: string): void {
    try {
      this.options.onGreeting?.({ step, attempt: this.greetingAttempts, ...(trigger ? { trigger } : {}), sinceAttachMs: Math.round(performance.now() - this.attachedAt), inputAudioMs: Math.round(this.inputAudio.samples / SAMPLES_PER_MS), ...(error ? { error } : {}) });
    } catch {
      // Logging must never affect the call.
    }
  }

  // Latency is telemetry: a failure here must never affect the call.
  private measure(record: () => void): void {
    try {
      record();
    } catch {
      // Ignore.
    }
  }

  // The caller's words reach us no earlier than their end on the session
  // timeline, so the smallest gap between arrival and end_ms places the
  // timeline's start. Output audio can be generated ahead of playback, so it
  // doesn't count.
  private observeTimeline(endMs: number | undefined): void {
    if (typeof endMs !== "number") return;
    const origin = performance.now() - endMs;
    this.timelineOrigin = this.timelineOrigin === undefined ? origin : Math.min(this.timelineOrigin, origin);
  }

  /** When the agent's speech so far will have finished playing, in performance.now() time. */
  private playbackEndsAt(): number {
    return this.timelineOrigin === undefined ? this.lastSpeechAt : this.timelineOrigin + this.lastSpeechEndMs;
  }

  /** The current position on the session timeline, as well as the worker can tell. */
  private timelineNow(): number {
    return this.timelineOrigin === undefined ? (this.turns.at(-1)?.endMs ?? 0) : Math.round(performance.now() - this.timelineOrigin);
  }

  /**
   * Runs `then` once the agent has said what it was just given: no
   * request is running and its speech since then, or since the answer that
   * followed, has played out. It stops waiting when the agent stays
   * silent, or after GOODBYE_MAX_MS. OpenAI's guide: close only when playback
   * has finished and no pending work needs the session.
   *
   * With `acknowledgedAt`, speech counts from OpenAI's acknowledgment of the
   * command that asked for it, so words already under way when it was sent
   * aren't taken for the reply. Without an acknowledgment by
   * WRAP_UP_ACK_WAIT_MS, it counts from the request.
   */
  private afterSpeech(then: () => void, acknowledgedAt?: () => number | undefined): void {
    const requestedAt = performance.now();
    const check = () => {
      if (this.finished) return;
      const now = performance.now();
      const acked = acknowledgedAt?.();
      if (acknowledgedAt && acked === undefined && now - requestedAt < WRAP_UP_ACK_WAIT_MS) {
        setTimeout(check, GOODBYE_POLL_MS);
        return;
      }
      const from = acked ?? requestedAt;
      const answered = this.runningDelegations === 0;
      const sentAt = Math.max(from, this.lastAnswerSentAt ?? from);
      const spoke = this.lastSpeechAt >= sentAt;
      const silentTooLong = answered && !spoke && now - sentAt > GOODBYE_START_MS;
      const playedOut = spoke && now - this.lastSpeechAt > GOODBYE_QUIET_MS && now > this.playbackEndsAt();
      if (now - requestedAt > GOODBYE_MAX_MS || silentTooLong || (answered && playedOut)) then();
      else setTimeout(check, GOODBYE_POLL_MS);
    };
    setTimeout(check, GOODBYE_POLL_MS);
  }

  /**
   * Ends the call for the agent's endCall. A caller who is done can still say
   * more first, and the call goes on; spam and abuse end once the goodbye has
   * played, whatever the caller says. A call already ending keeps its reason,
   * except that spam and abuse replace it, so a spam call that ends during a
   * wrap-up is still recorded as spam and isn't billed.
   */
  end(reason: AgentEnd): void {
    if (reason === "caller_finished") this.endWhenCallerDone();
    else this.endAfterGoodbye(reason);
  }

  /** Ends the call once the agent has said goodbye. Nothing the caller says stops it. */
  private endAfterGoodbye(reason: AgentEnd): void {
    if (this.finished) return;
    this.endReason = reason;
    if (this.ending) return;
    this.beginEnding();
    this.afterSpeech(() => this.endSession());
  }

  // Nothing asks a caller who is being hung up on whether they're still there.
  private beginEnding(): void {
    this.ending = true;
    clearTimeout(this.silenceTimer);
  }

  /**
   * Ends the call once the caller is done: GPT-Live handed the call to the
   * agent, which ended it. The hangup waits until the request is answered,
   * GPT-Live's goodbye after that answer has played (or it stayed silent for
   * GOODBYE_START_MS), and both sides have been quiet for
   * CALLER_DONE_QUIET_MS, or CALLER_DONE_MAX_MS at most. When the caller
   * speaks after that request, even before the agent ended the call, the
   * caller check decides; without one, or when they want more, or on another
   * request, it's cancelled and the call goes on.
   */
  private endWhenCallerDone(): void {
    if (this.ending || this.finished || this.pendingHangup) return;
    const answering = this.answering;
    const afterMs = answering?.offsetMs ?? this.timelineNow();
    // GPT-Live can hand the call over mid-sentence, so the caller may already
    // have said more. Those words get the same check as words after the
    // hangup was requested; without a check, the call goes on.
    const callerSpoke = this.lastCallerStartMs > afterMs;
    // A newer request or a transfer means the call isn't over.
    this.hangupCancelled = (answering !== undefined && answering.revision !== this.latestRevision) || this.transfer !== undefined || (callerSpoke && !this.callerDone);
    if (this.hangupCancelled) return;
    this.endReason ??= "caller_finished";
    const hangup: PendingHangup = { afterMs, requestedAt: performance.now(), ...(callerSpoke ? { callerSpoke } : {}) };
    this.pendingHangup = hangup;
    setTimeout(() => this.hangUpWhenQuiet(hangup), GOODBYE_POLL_MS);
  }

  private hangUpWhenQuiet(hangup: PendingHangup): void {
    if (this.pendingHangup !== hangup) return;
    // A wrap-up or a non-cancellable end took the call over.
    if (this.ending || this.finished) {
      this.pendingHangup = undefined;
      return;
    }
    if (this.transfer) {
      this.cancelHangup();
      return;
    }
    const now = performance.now();
    if (hangup.callerSpoke) {
      if (!hangup.checking && now - this.lastCallerAt >= CALLER_CHECK_QUIET_MS) this.checkCallerDone(hangup);
      setTimeout(() => this.hangUpWhenQuiet(hangup), GOODBYE_POLL_MS);
      return;
    }
    const quietSince = Math.max(this.playbackEndsAt(), this.lastSpeechAt, this.lastCallerAt, this.lastCallerVoiceAt);
    // The goodbye follows the result that ended the call, unless GPT-Live stays silent.
    const answeredAt = Math.max(this.lastAnswerSentAt ?? 0, hangup.requestedAt);
    const saidGoodbye = hangup.replied === true || this.lastSpeechAt >= answeredAt || now - answeredAt > GOODBYE_START_MS;
    const done = this.runningDelegations === 0 && saidGoodbye && now - quietSince >= (hangup.replied ? MISSED_GOODBYE_HANGUP_QUIET_MS : CALLER_DONE_QUIET_MS);
    if (!done && now - Math.max(hangup.requestedAt, this.lastCallerAt) < CALLER_DONE_MAX_MS) {
      setTimeout(() => this.hangUpWhenQuiet(hangup), GOODBYE_POLL_MS);
      return;
    }
    this.pendingHangup = undefined;
    this.endSession();
  }

  // The caller kept the call going, so the pending hangup is off.
  private cancelHangup(): void {
    if (!this.pendingHangup) return;
    this.pendingHangup = undefined;
    this.hangupCancelled = true;
    // The caller wasn't done after all. A wrap-up that took the call over meanwhile keeps the first reason.
    if (!this.ending) this.endReason = undefined;
  }

  // The caller said something. Words after the request that ended the call
  // hold the hangup for a check, or cancel it when there's no check.
  private heardCaller(startMs: number): void {
    this.lastCallerAt = performance.now();
    this.lastCallerStartMs = Math.max(this.lastCallerStartMs, startMs);
    this.settleGreeting(startMs);
    const hangup = this.pendingHangup;
    if (!hangup || startMs <= hangup.afterMs) return;
    if (this.callerDone) hangup.callerSpoke = true;
    else this.cancelHangup();
  }

  // Either side spoke, so once both are quiet the worker may ask whether
  // GPT-Live just answered a goodbye. Every new word restarts the wait.
  private watchForMissedGoodbye(): void {
    if (!this.callerLeaving) return;
    clearTimeout(this.missedGoodbyeTimer);
    this.missedGoodbyeTimer = setTimeout(() => this.checkMissedGoodbye(), MISSED_GOODBYE_QUIET_MS);
  }

  private checkMissedGoodbye(): void {
    const callerLeaving = this.callerLeaving;
    const heard = this.lastCallerStartMs;
    // The caller's transcript can lag GPT-Live's reply, so words they said
    // before the reply ended can land after it.
    const lagging = this.turns.at(-1)?.role === "caller" && heard <= this.lastSpeechEndMs;
    const reply = this.turns.at(lagging ? -2 : -1);
    const callerTurn = this.turns.at(lagging ? -3 : -2);
    const unanswered = () => !this.ending && !this.finished && !this.pendingHangup && !this.transfer && !this.passcode && this.runningDelegations === 0 && heard === this.lastCallerStartMs;
    if (!callerLeaving || !unanswered() || heard <= this.missedGoodbyeCheckedMs || callerTurn?.role !== "caller" || reply?.role !== "agent") return;
    // A timer can fire just before performance.now() reaches its delay.
    const waitMs = this.lastCallerAt + MISSED_GOODBYE_QUIET_MS - performance.now();
    if (waitMs > 0) {
      this.missedGoodbyeTimer = setTimeout(() => this.checkMissedGoodbye(), waitMs);
      return;
    }
    // A question or a longer reply carries the conversation on.
    const text = reply.text.trim();
    if (text.endsWith("?") || spokenWordCount(text) > MISSED_GOODBYE_MAX_WORDS) return;
    this.missedGoodbyeCheckedMs = heard;
    void callerLeaving(this.conversationText(), this.abort.signal).catch(() => false).then((leaving) => {
      if (!leaving || !unanswered()) return;
      this.hangupCancelled = false;
      this.endReason ??= "caller_finished";
      const hangup: PendingHangup = { afterMs: heard, requestedAt: performance.now(), replied: true };
      this.pendingHangup = hangup;
      this.hangUpWhenQuiet(hangup);
    });
  }

  // Asks whether the caller's words after the request that ended the call
  // only say goodbye. If so, the hangup goes ahead; otherwise, or when the
  // check fails, the call goes on.
  private checkCallerDone(hangup: PendingHangup): void {
    hangup.checking = true;
    const heard = this.lastCallerStartMs;
    void this.callerDone!(this.conversationText(), this.abort.signal).catch(() => false).then((done) => {
      if (this.pendingHangup !== hangup) return;
      hangup.checking = false;
      // The caller said more while the check ran, so it runs again on their newest words.
      if (this.lastCallerStartMs > heard) return;
      if (!done) {
        this.cancelHangup();
        return;
      }
      hangup.callerSpoke = false;
      hangup.afterMs = heard;
    });
  }

  /**
   * Ends a call that's still going: tells GPT-Live why and asks for a short
   * goodbye, then ends the call once it has played. Resolves once OpenAI has
   * finalized the call or the finalization timeout passed.
   */
  wrapUp(reason: LiveCallWrapUp): Promise<void> {
    if (!this.ending && !this.finished) {
      this.beginEnding();
      this.endReason ??= reason;
      this.send({ type: "session.commentary.append", delegation_id: null, content: WRAP_UP[reason], event_id: `wrap_up_${reason}` }, { kind: "wrap_up" });
      this.afterSpeech(() => this.endSession(), () => this.wrapUpAckedAt);
    }
    return this.whenFinished;
  }

  /**
   * Takes the next PIN the caller types on the keypad for `check`. The digits
   * stay out of the transcript and the next request, and GPT-Live, which never
   * hears key presses, is told the outcome. A PIN ends at the pound key, at
   * the longest PIN length, or PASSCODE_KEY_GAP_MS after the last key once it's
   * long enough; star starts it over. A PIN that didn't match can be typed
   * again. Returns false once the call is ending.
   */
  collectPasscode(check: KeypadPasscodeCheck): boolean {
    if (this.ending || this.finished) return false;
    clearTimeout(this.passcode?.timer);
    this.passcode = { check, digits: "", checking: false };
    this.schedulePasscodeEnd(this.passcode);
    return true;
  }

  private passcodeKey(passcode: NonNullable<LiveCallController["passcode"]>, key: string): void {
    this.silenceCheckIns = 0;
    this.resetSilenceTimer();
    // Keys pressed while the PIN is being checked don't count.
    if (passcode.checking) return;
    if (key === "*") passcode.digits = "";
    if (key === "#" && passcode.digits) return void this.checkPasscode(passcode);
    if (/^[0-9]$/.test(key)) {
      passcode.digits += key;
      if (passcode.digits.length >= CONTACT_PASSCODE_MAX_LENGTH) return void this.checkPasscode(passcode);
    }
    this.schedulePasscodeEnd(passcode);
  }

  // A PIN as long as the shortest one is checked after a pause; anything
  // shorter, or nothing at all, stops the keypad taking a PIN after a long one.
  private schedulePasscodeEnd(passcode: NonNullable<LiveCallController["passcode"]>): void {
    clearTimeout(passcode.timer);
    const complete = passcode.digits.length >= CONTACT_PASSCODE_MIN_LENGTH;
    passcode.timer = setTimeout(() => {
      if (this.passcode !== passcode || passcode.checking) return;
      if (complete) void this.checkPasscode(passcode);
      else this.passcode = undefined;
    }, complete ? PASSCODE_KEY_GAP_MS : PASSCODE_IDLE_MS);
  }

  private async checkPasscode(passcode: NonNullable<LiveCallController["passcode"]>): Promise<void> {
    clearTimeout(passcode.timer);
    passcode.checking = true;
    const digits = passcode.digits;
    passcode.digits = "";
    const now = this.timelineNow();
    this.appendTranscript("caller", " [typed a PIN]", now, now, true);
    let outcome: KeypadPasscodeOutcome;
    try {
      outcome = await passcode.check(digits);
    } catch (error) {
      console.error(`[live] ${this.options.sessionId} keypad PIN check failed`, error instanceof Error ? error.message : error);
      outcome = { status: "failed", reason: "The PIN couldn't be checked.", result: { ok: false, reason: "The PIN couldn't be checked." } };
    }
    passcode.checking = false;
    // The agent started a new check meanwhile, or the call is ending.
    if (this.passcode !== passcode || this.ending || this.finished) return;
    this.latestPasscode = fitToAppend(JSON.stringify(outcome.result));
    if (outcome.status === "retry") this.schedulePasscodeEnd(passcode);
    else this.passcode = undefined;
    this.send({ type: "session.instructions.append", delegation_id: null, content: passcodeCommand(outcome), event_id: `passcode_${++this.passcodeChecks}` });
  }

  /** False while a transfer is under way or the call is ending, so the worker reserves no transfer attempt. */
  canTransfer(): boolean {
    return !this.transfer && !this.ending && !this.finished;
  }

  /**
   * Transfers a phone call with a SIP REFER once the agent has told the
   * caller, the way endAfterGoodbye waits for the goodbye. Returns false when
   * no transfer starts: one is already under way or the call is ending.
   * onTransfer reports "referring" when the REFER goes out, "referred" when
   * OpenAI accepts it, then "completed" or "failed".
   */
  transferAfterAnnouncement(targetUri: string): boolean {
    if (!this.canTransfer()) return false;
    this.transfer = "announcing";
    this.afterSpeech(() => {
      // The call started ending during the announcement, so it's not transferred.
      if (this.ending || this.finished) {
        this.transfer = undefined;
        return;
      }
      this.transfer = "referring";
      this.transferred = true;
      this.options.onTransfer?.("referring");
      this.options.client.live.sessions.refer(this.options.sessionId, { target_uri: targetUri }).then(() => {
        // transport.answered can beat the REFER's own response.
        if (this.transfer !== "referring") return;
        this.transfer = "referred";
        this.options.onTransfer?.("referred");
        this.transferTimer = setTimeout(() => this.transferFailed(`no session.closed or transport outcome ${TRANSFER_OUTCOME_MS / 1000} seconds after the REFER`), TRANSFER_OUTCOME_MS);
      }, (error: unknown) => this.transferFailed(error instanceof Error ? error.message : String(error)));
    });
    return true;
  }

  private transferAnswered(): void {
    if (this.transfer !== "referring" && this.transfer !== "referred") return;
    this.transfer = undefined;
    clearTimeout(this.transferTimer);
    this.options.onTransfer?.("completed");
  }

  // The caller is still with the agent, which offers to take a message.
  // Clearing the transfer lets a later one be tried.
  private transferFailed(message: string): void {
    if (this.transfer !== "referring" && this.transfer !== "referred") return;
    this.transfer = undefined;
    this.transferred = false;
    clearTimeout(this.transferTimer);
    console.error(`[live] ${this.options.sessionId} transfer failed`, message);
    this.send({ type: "session.instructions.append", delegation_id: null, content: TRANSFER_FAILED, event_id: `transfer_failed_${Date.now()}` });
    this.messageOffered = true;
    this.options.onTransfer?.("failed");
  }

  /**
   * Lets go of a call another worker took over: closes the sideband without
   * hanging up. onClose reports the close reason "detached", and the new
   * owner finishes the call and keeps its transcript.
   */
  detach(): void {
    this.finish(DETACHED);
  }

  /**
   * Ends the session: a SIP hangup for phone calls, session.close for browser
   * calls. The sideband stays open until session.closed brings the final usage,
   * or the finalization timeout passes. The call counts as ending from here,
   * so nothing more is said to the closing session.
   */
  endSession(): void {
    if (this.finished || this.finalizeTimer) return;
    this.beginEnding();
    this.finalizeTimer = setTimeout(() => this.finish("finalize_timeout"), FINALIZE_TIMEOUT_MS);
    if (this.options.phone) {
      void this.options.client.live.sessions.hangup(this.options.sessionId).catch(() => this.send({ type: "session.close" }));
    } else {
      this.send({ type: "session.close" });
    }
  }

  private armSilence(): void {
    if (this.silenceArmed) return;
    this.silenceArmed = true;
    this.resetSilenceTimer();
  }

  private resetSilenceTimer(): void {
    clearTimeout(this.silenceTimer);
    // OpenAI's guide: transcript gaps alone don't establish silence, so a
    // request still being answered counts as activity too. Reflected output
    // audio doesn't: it can cover silence.
    if (!this.options.silenceTimeoutMs || !this.silenceArmed || this.finished || this.ending || this.runningDelegations > 0) return;
    // Silence starts once the agent's audio has played, which can trail its
    // transcript, and an answer it hasn't spoken yet holds it.
    const now = performance.now();
    const playingMs = Math.max(0, this.playbackEndsAt() - now);
    const heldMs = Math.max(0, this.unspokenAnswerHeldUntil() - now);
    const checkInMs = this.options.silenceCheckInMs;
    if (checkInMs && this.silenceCheckIns < SILENCE_CHECK_INS.length) {
      this.silenceTimer = setTimeout(() => this.checkInOnSilence(), Math.max(playingMs + checkInMs, heldMs));
      return;
    }
    this.silenceTimer = setTimeout(() => this.options.onTimeout?.("silence_timeout"), Math.max(playingMs + this.options.silenceTimeoutMs, heldMs));
  }

  /** Until when an answer sent after the agent last spoke holds the silence timer, in performance.now() time. */
  private unspokenAnswerHeldUntil(): number {
    const sentAt = this.lastAnswerSentAt;
    return sentAt !== undefined && sentAt > this.lastSpeechAt ? sentAt + UNSPOKEN_ANSWER_WAIT_MS : Number.NEGATIVE_INFINITY;
  }

  // The agent's own speech resets the timer but not the count, so the
  // check-ins lead to the goodbye; only the caller starts them over.
  private checkInOnSilence(): void {
    if (this.ending || this.finished) return;
    // A caller waiting on a transfer, typing a PIN or about to be hung up on isn't gone.
    if (this.transfer || this.passcode || this.pendingHangup) return this.resetSilenceTimer();
    // The timeline origin came in later than the timer was set, and shows the agent still playing.
    if (this.playbackEndsAt() > performance.now()) return this.resetSilenceTimer();
    const content = SILENCE_CHECK_INS[this.silenceCheckIns]!;
    this.silenceCheckIns += 1;
    this.send({ type: "session.commentary.append", delegation_id: null, content, event_id: `check_in_${++this.checkInsSent}` }, { kind: "update" });
    this.resetSilenceTimer();
  }

  // Report every turn except the one still in progress.
  private emitFinishedTurns(includeLast: boolean): void {
    const ready = includeLast ? this.turns.length : this.turns.length - 1;
    for (; this.emittedTurns < ready; this.emittedTurns += 1) {
      const turn = this.turns[this.emittedTurns]!;
      const startedAt = this.wallClock(turn.startMs);
      const endedAt = this.wallClock(turn.endMs);
      this.options.onTurn?.({ sequence: this.emittedTurns + 1, speaker: turn.role === "caller" ? "caller" : "assistant", text: turn.text, ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}), interrupted: turn.interrupted === true });
    }
  }

  /** A session timeline position as a wall-clock time, once the timeline is placed. */
  private wallClock(timelineMs: number): Date | undefined {
    if (this.timelineOrigin === undefined) return undefined;
    return new Date(Math.round(Date.now() - performance.now() + this.timelineOrigin + timelineMs));
  }

  private appendTranscript(role: Turn["role"], delta: string, endMs: number, startMs?: number, keypad = false): void {
    if (role === "caller") this.silenceCheckIns = 0;
    if (role === "caller" && delta.trim()) this.silenceArmed = true;
    this.resetSilenceTimer();
    const last = this.turns.at(-1);
    if (last?.role === role) {
      last.text += delta;
      last.endMs = endMs;
    } else {
      const turnStartMs = startMs ?? endMs;
      // The caller started while the agent was still speaking. Their
      // transcript can arrive after a reply to it has begun, so a start
      // before the agent's turn doesn't count.
      if (role === "caller" && !keypad && last && turnStartMs >= last.startMs && turnStartMs < Math.max(last.endMs, this.lastSpeechEndMs)) last.interrupted = true;
      this.turns.push({ role, text: delta, startMs: turnStartMs, endMs });
      this.emitFinishedTurns(false);
    }
    if (role !== "caller") return;
    if (delta.trim()) this.heardCaller(startMs ?? endMs);
    this.transcriptWaiters = this.transcriptWaiters.filter((waiter) => {
      if (endMs < waiter.offsetMs) return true;
      waiter.resolve();
      return false;
    });
  }

  private async waitForCallerTranscript(offsetMs: number): Promise<void> {
    const lastCaller = [...this.turns].reverse().find((turn) => turn.role === "caller");
    if (lastCaller && lastCaller.endMs >= offsetMs) return;
    await new Promise<void>((resolve) => {
      const waiter = { offsetMs, resolve };
      this.transcriptWaiters.push(waiter);
      setTimeout(() => {
        this.transcriptWaiters = this.transcriptWaiters.filter((item) => item !== waiter);
        resolve();
      }, TRANSCRIPT_WAIT_MS);
    });
  }

  private conversationText(): string {
    return this.turns.map((turn) => `${turn.role === "caller" ? "Caller" : "Receptionist"}: ${turn.text.trim()}`).join("\n");
  }

  private delegationPrompt(callLanguage: string | undefined): string {
    // The spoken transcript can lag or omit earlier answers, so list them
    // explicitly; otherwise the agent re-answers requests it already handled.
    const earlier = this.delegations.filter((item) => !item.failed && !item.superseded && !item.endedCall).map((item) => `- ${item.answer}`);
    const language = callerLanguage(this.turns.filter((turn) => turn.role === "caller").map((turn) => turn.text), callLanguage ?? "the language of the conversation");
    return [
      `Conversation so far:\n${this.conversationText()}`,
      // The delegation event carries no request text, so a late attach leaves
      // the agent without the caller's first words.
      this.lateAttach ? "The conversation above is missing its start, because the backend joined the call late. If the request needs details that aren't shown, say which ones to ask the caller for instead of guessing them." : "",
      earlier.length ? `Answers already given in this call:\n${earlier.join("\n")}` : "",
      this.completedActions.length ? `Actions already taken in this call, with their results. Don't repeat them; change them if the caller changed their request:\n${this.completedActions.join("\n")}` : "",
      this.latestLookup ? `Latest lookup in this call. Reuse it while it still answers the request:\n${this.latestLookup}` : "",
      this.latestPasscode ? `Keypad PIN check in this call. The caller typed the PIN on the keypad, so it isn't in the conversation:\n${this.latestPasscode}` : "",
      this.unheardResults.length ? `Results of earlier requests the caller hasn't heard, because they asked something else first. Include them if they still matter:\n${this.unheardResults.map((result) => `- ${result}`).join("\n")}` : "",
      this.savedQuestions.length ? `Questions this call already put on the team's list of unanswered questions. When the caller asks about one of them again, in other words or in more detail, leave it out of unansweredQuestion:\n${this.savedQuestions.map((question) => `- ${question}`).join("\n")}` : "",
      // Each request runs on its own, so each unanswered one used to end with
      // a new message offer, which GPT-Live read aloud.
      "The voice model handed you the caller's most recent request. Handle that request; earlier requests are already answered. Return the relevant facts, the request's current status, and the next step. When the conversation above already has an offer to take a message, the next step isn't another one, unless the caller asks to leave a message or to reach the team.",
      `The caller is speaking ${language}. Write your answer in ${language}, whatever language the knowledge passages and business facts are in. If the caller asked to switch to another language, use that one.`,
    ].filter(Boolean).join("\n\n");
  }

  // Keeps what the next request needs from this one's tool calls. See ToolKind.
  private rememberResults(steps: StepLike[]): void {
    for (const step of steps) {
      for (const result of step.toolResults) {
        const output = fitToAppend(JSON.stringify(result.output ?? null));
        const { kind } = toolUse(result.toolName);
        if (kind === "answer") {
          const previous = this.completedActions.findIndex((line) => line.startsWith(`- ${result.toolName}:`));
          if (previous >= 0) this.completedActions.splice(previous, 1);
        }
        if (kind === "action" || kind === "answer") this.completedActions.push(`- ${result.toolName}: ${output}`);
        if (kind === "reusable_lookup") this.latestLookup = `${result.toolName}: ${output}`;
      }
    }
    this.completedActions.splice(0, Math.max(0, this.completedActions.length - MAX_REMEMBERED_ACTIONS));
  }

  // Quiet progress while the request isn't done. OpenAI's guide: say what
  // finished and whether anything was booked yet, with session.thinking.append.
  private reportProgress(delegationId: string, revision: number, steps: StepLike[], step: StepLike): void {
    if (revision !== this.latestRevision || !step.toolCalls.length) return;
    // A step whose results are spoken as they are is the last one; its result follows at once.
    if (directToolAnswer(step) !== undefined) return;
    const done = step.toolResults.map((result) => `${toolUse(result.toolName).progress}${succeeded(result.output) ? "" : " (it didn't go through)"}`);
    const changed = steps.some((item) => item.toolResults.some((result) => toolUse(result.toolName).kind === "action" && succeeded(result.output)));
    const content = `Progress on the caller's request: ${done.join("; ") || "working on it"}. ${changed ? "" : "Nothing has been booked, changed or saved yet."}`.trim();
    this.send({ type: "session.thinking.append", delegation_id: delegationId, content: fitToAppend(content), event_id: `progress_${delegationId}_${steps.length}` }, { kind: "update", delegationId });
  }

  /**
   * What GPT-Live hears for the agent's reply, and whether a message has been
   * offered once it does. The text is empty when nothing can be spoken. Once
   * the agent ended the call, only the answer matters.
   */
  private replyText(reply: LiveReply, ended: boolean, messageOffered: boolean): { text: string; messageOffered: boolean } {
    if (reply === undefined) return { text: "", messageOffered };
    if (typeof reply === "string") return { text: ended ? reply : withMessageOfferNote(reply, messageOffered), messageOffered };
    if (ended) return { text: reply.answer.trim(), messageOffered };
    return composeLiveAnswer(reply, messageOffered);
  }

  // An agent without the recorder, such as a prospect demo's, saves nothing.
  private saveQuestion(agent: ConversationAgent, found: { outcome: UnansweredQuestionOutcome; question?: string }): UnansweredQuestionOutcome {
    if (!agent.saveUnansweredQuestion) return "none";
    if (found.question) {
      agent.saveUnansweredQuestion(found.question);
      // One line each, as long as the list keeps it, and only the latest few.
      this.savedQuestions.push(found.question.replace(/\s+/gu, " ").slice(0, MAX_SAVED_QUESTION_CHARS));
      this.savedQuestions.splice(0, Math.max(0, this.savedQuestions.length - MAX_SAVED_QUESTIONS));
    }
    return found.outcome;
  }

  private async handleDelegation(event: DelegationCreatedEvent): Promise<void> {
    const delegationId = event.delegation.id;
    const revision = ++this.latestRevision;
    const receivedAt = performance.now();
    // Another request means the caller isn't done after all.
    this.cancelHangup();
    this.runningDelegations += 1;
    // GPT-Live handed over a request, so the caller has spoken.
    this.silenceArmed = true;
    this.resetSilenceTimer();
    const previous = this.delegationQueue;
    let release!: () => void;
    this.delegationQueue = new Promise<void>((resolve) => { release = resolve; });
    try {
      await this.waitForCallerTranscript(event.offset_ms);
      const transcriptReadyAt = performance.now();
      // One request at a time, so an action and a correction to it never race.
      await previous;
      const queueReadyAt = performance.now();
      if (this.finished) return;

      let answer = FAILED_ANSWER;
      let tools: string[] = [];
      let modelSteps = 0;
      let directAnswer = false;
      let failed = false;
      let ended = false;
      // Whether a message has been offered on the call once GPT-Live hears this answer.
      let messageOffered = this.messageOffered;
      // A saved message counts even when GPT-Live never hears this answer.
      let savedMessage = false;
      let usage: LanguageModelUsage | undefined;
      let unanswered: UnansweredQuestionOutcome = "none";
      const stepMs: number[] = [];
      const steps: StepLike[] = [];
      let toolMs = 0;
      let stepStartedAt = queueReadyAt;
      // A slow answer gets a spoken update, so the caller knows it's still
      // coming. Once the call is ending, the goodbye was the last word.
      const stillWorking = setTimeout(() => {
        if (revision === this.latestRevision && !this.ending && !this.pendingHangup && !endsCall(steps)) this.send({ type: "session.commentary.append", delegation_id: delegationId, content: STILL_WORKING, event_id: `working_${delegationId}` }, { kind: "update", delegationId });
      }, STILL_WORKING_MS);
      const delegationAbort = new AbortController();
      const abortOnCallEnd = () => delegationAbort.abort();
      this.abort.signal.addEventListener("abort", abortOnCallEnd);
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeoutTimer = setTimeout(() => {
          delegationAbort.abort();
          reject(new Error(`The request took over ${DELEGATION_TIMEOUT_MS / 1000} seconds.`));
        }, DELEGATION_TIMEOUT_MS);
      });
      try {
        const { agent, language } = await this.ready;
        // endWhenCallerDone() reads this when the agent ends the call.
        this.answering = { offsetMs: event.offset_ms, revision };
        const result = await Promise.race([timedOut, agent.generate({
          prompt: this.delegationPrompt(language),
          abortSignal: delegationAbort.signal,
          onStepEnd: (step) => {
            const now = performance.now();
            stepMs.push(Math.round(now - stepStartedAt));
            stepStartedAt = now;
            steps.push(step as unknown as StepLike);
            this.reportProgress(delegationId, revision, steps, step as unknown as StepLike);
          },
          onToolExecutionEnd: (execution) => { toolMs += execution.toolExecutionMs; },
        })]);
        tools = result.steps.flatMap((step) => step.toolCalls.map((call) => call.toolName));
        modelSteps = result.steps.length;
        usage = result.totalUsage;
        ended = endsCall(result.steps as unknown as StepLike[]);
        this.rememberResults(result.steps as unknown as StepLike[]);
        // When the loop stopped on a tool GPT-Live can speak from directly, the
        // last step has no text of its own.
        const lastStep = result.steps.at(-1) as unknown as StepLike | undefined;
        const direct = directToolAnswer(lastStep);
        directAnswer = direct !== undefined;
        if (tookMessage(result.steps as unknown as StepLike[])) savedMessage = messageOffered = true;
        let text: string;
        const reply = direct ?? readLiveReply(structuredOutput(result), result.text);
        unanswered = this.saveQuestion(agent, unansweredQuestion(reply, result.steps as unknown as StepLike[]));
        ({ text, messageOffered } = this.replyText(reply, ended, messageOffered));
        if (text) answer = fitToAppend(text);
        else failed = true;
      } catch (error) {
        failed = true;
        ended = endsCall(steps);
        // A step before the failure may have booked or saved something, so the next request must know.
        this.rememberResults(steps);
        // A model that wrote plain sentences, or JSON the SDK couldn't read,
        // instead of the structured answer still answered.
        const unreadReply = ended ? undefined : unstructuredReply(error);
        // Before the return below: a gap an empty search found is saved even
        // when the caller hung up before the answer.
        const found = unansweredQuestion(unreadReply, steps);
        unanswered = found.question ? this.saveQuestion((await this.ready).agent, found) : found.outcome;
        if (this.abort.signal.aborted) return;
        if (tookMessage(steps)) savedMessage = messageOffered = true;
        const unread = ended ? { text: "", messageOffered } : this.replyText(unreadReply, false, messageOffered);
        if (unread.text) {
          failed = false;
          answer = fitToAppend(unread.text);
          messageOffered = unread.messageOffered;
          tools = steps.flatMap((step) => step.toolCalls.map((call) => call.toolName));
          modelSteps = steps.length;
          console.warn(`[live] ${this.options.sessionId} delegation ${delegationId} answered without the structured fields`);
        } else {
          console.error(`[live] ${this.options.sessionId} delegation ${delegationId} failed`, error instanceof Error ? error.message : error);
        }
      } finally {
        this.answering = undefined;
        clearTimeout(stillWorking);
        clearTimeout(timeoutTimer);
        this.abort.signal.removeEventListener("abort", abortOnCallEnd);
      }
      if (failed && !ended) answer = withMessageOfferNote(answer, messageOffered);
      const answeredAt = performance.now();

      // OpenAI's guide: when the caller changes a request, ignore results from
      // the outdated one. GPT-Live keeps it as background facts, and the newer
      // request's backend sees it. A transfer under way is the exception: the
      // caller is about to be connected, so GPT-Live says so, safety step first.
      const superseded = revision < this.latestRevision && !startedTransfer(steps);
      if (savedMessage) this.messageOffered = true;
      if (superseded) {
        if (!failed && !ended) this.unheardResults.push(answer);
        this.send({ type: "session.thinking.append", delegation_id: delegationId, content: fitToAppend(`The caller made a newer request before this one finished, so this result is background only: ${answer}`), event_id: `answer_${delegationId}` }, { kind: "update", delegationId });
      } else if (ended && (this.hangupCancelled || this.pendingHangup?.callerSpoke) && !this.ending) {
        // The caller spoke again, so GPT-Live replies to them: a goodbye now could cut them off.
        this.send({ type: "session.thinking.append", delegation_id: delegationId, content: CALLER_SPOKE_AGAIN, event_id: `answer_${delegationId}` }, { kind: "update", delegationId });
      } else {
        this.unheardResults = [];
        this.lastAnswerSentAt = performance.now();
        // GPT-Live offers a message after a failed request too.
        this.messageOffered = messageOffered || (failed && !ended);
        // GPT-Live says its goodbye when it hears the call is ending, and the hangup waits for it.
        this.send({ type: "session.commentary.append", delegation_id: delegationId, content: ended && failed ? CALL_ENDING : answer, event_id: `answer_${delegationId}` }, { kind: "answer", delegationId });
      }

      const timing: DelegationTiming = {
        delegationId,
        offsetMs: event.offset_ms,
        transcriptWaitMs: Math.round(transcriptReadyAt - receivedAt),
        queueMs: Math.round(queueReadyAt - transcriptReadyAt),
        agentMs: Math.round(answeredAt - queueReadyAt),
        totalMs: Math.round(answeredAt - receivedAt),
        tools,
        modelSteps,
        directAnswer,
        stepMs,
        toolMs: Math.round(toolMs),
        answer,
        failed,
        superseded,
        endedCall: ended,
        unansweredQuestion: unanswered,
        ...(usage ? { usage } : {}),
      };
      this.delegations.push(timing);
      this.options.onDelegation?.(timing);
    } finally {
      this.runningDelegations -= 1;
      this.resetSilenceTimer();
      release();
    }
  }

  private finish(closeReason?: string, billedSeconds?: number, sessionClosed = false): void {
    if (this.finished) return;
    this.finished = true;
    const detached = closeReason === DETACHED;
    // Without the sideband nobody answers delegations, so end the session
    // rather than leave the caller talking to it while OpenAI keeps billing.
    // A detached call belongs to another worker now, and a re-attach that
    // never heard from the session leaves the decision to its worker.
    const leaveSession = detached || (this.options.firstEventTimeoutMs !== undefined && !this.sessionAlive);
    if (!sessionClosed && !this.finalizeTimer && !leaveSession) this.endWithoutSideband();
    for (const timer of [this.silenceTimer, this.durationTimer, this.topUpTimer, this.firstGreetingTimer, this.greetingRetryTimer, this.greetingGiveUpTimer, this.finalizeTimer, this.firstEventTimer, this.transferTimer, this.passcode?.timer]) clearTimeout(timer);
    this.passcode = undefined;
    this.abort.abort();
    this.socket?.close({ code: 1000, reason: "session finished" });
    // The new owner saves the transcript from here, under its own numbering.
    if (!detached) this.emitFinishedTurns(true);
    let latency: LiveCallLatency | undefined;
    this.measure(() => { latency = this.latency.summarize(); });
    // OpenAI's guide: without session.closed, keep the latest observed usage
    // and mark it unconfirmed.
    const seconds = sessionClosed ? billedSeconds : this.latestUsageSeconds;
    this.options.onClose?.({
      sessionId: this.options.sessionId,
      ...(this.sessionModel ? { sessionModel: this.sessionModel } : {}),
      durationMs: Date.now() - this.startedAt,
      usageConfirmed: sessionClosed && billedSeconds !== undefined,
      delegations: this.delegations,
      ...(seconds !== undefined ? { billedSeconds: seconds } : {}),
      ...(closeReason ? { closeReason } : {}),
      end: this.transferred ? "transferred" : this.endReason ?? endFromCloseReason(closeReason),
      ...(latency ? { latency } : {}),
      outputAudio: this.outputAudio,
      inputAudio: {
        chunks: this.inputAudio.chunks,
        coveredMs: Math.round(this.inputAudio.samples / SAMPLES_PER_MS),
        loudMs: Math.round(this.inputAudio.loudSamples / SAMPLES_PER_MS),
        payloadBytes: this.inputAudio.payloadBytes,
      },
      lateAttach: this.lateAttach,
      ...(this.firstEventMs !== undefined ? { firstEventMs: this.firstEventMs } : {}),
    });
    this.resolveFinished();
  }

  // The sideband is gone. A phone call still has OpenAI's SIP hangup; a
  // browser call is closed over a fresh sideband connection.
  private endWithoutSideband(): void {
    if (this.options.phone) {
      void this.options.client.live.sessions.hangup(this.options.sessionId).catch(() => undefined);
      return;
    }
    void closeLiveSession(this.options.client, this.options.sessionId);
  }
}

/**
 * Closes a session from the server with session.close over its own sideband
 * connection, then waits for session.closed. Used for browser sessions, which
 * OpenAI's SIP hangup doesn't cover.
 */
export async function closeLiveSession(client: OpenAI, sessionId: string, timeoutMs = 5_000): Promise<void> {
  await new Promise<void>((resolve) => {
    let socket: SidebandWS | undefined;
    const done = () => {
      clearTimeout(timer);
      try {
        socket?.close({ code: 1000, reason: "session closed" });
      } catch {
        // Already closed.
      }
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    try {
      socket = new SidebandWS(client, { session_id: sessionId, graceful_close: true });
      socket.on("session.closed", done);
      socket.on("close", done);
      socket.on("error", () => undefined);
      socket.send({ type: "session.close" });
    } catch {
      done();
    }
  });
}
