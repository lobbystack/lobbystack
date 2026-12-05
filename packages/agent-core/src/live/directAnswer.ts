import { countKnowledgeTokens } from "@lobbystack/domain";

import { describeClosure, describeServices, type ServiceFact, type UpcomingClosure } from "../businessFacts";
import type { ToolName } from "../capabilities";

// On a call, GPT-Live phrases whatever the agent hands back, so some tool
// results need no second model step to put them into words: a list read from
// the snapshot, or confirmation that a message was saved. Stopping after those
// tools saves a whole model round trip (about a second) while the caller waits.
//
// OpenAI's GPT-Live guide: commentary carries facts for GPT-Live to say in its
// own words, and standing behavior belongs in its instructions. So these are
// plain facts; the live instructions say what to do with each kind of result.

/** What GPT-Live hears, as silent background, once the agent has ended the call. */
export const CALL_ENDING = "The call is ending.";

/** Commentary appends are capped at 500 tokens; keep a direct answer well inside that. */
export const MAX_DIRECT_ANSWER_CHARS = 1_200;
const MAX_ANSWER_TOKENS = 480;

type ToolCallLike = { toolCallId: string; toolName: string };
type ToolResultLike = { toolCallId: string; toolName: string; input: unknown; output: unknown };
export type DirectAnswerStep = { toolCalls: ToolCallLike[]; toolResults: ToolResultLike[] };

type Formatter = (input: Record<string, unknown>, output: Record<string, unknown>) => string | undefined;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const NO_KNOWLEDGE = "The business's knowledge base has nothing on this question.";
/** When the agent found passages but none answers the question. */
const NOT_ANSWERED = "The business's information doesn't answer this question.";

// Passages found go back to the agent, which writes the answer from all of
// them in the caller's language. Passed on raw, only about one fit, and
// GPT-Live read French or Spanish page text aloud to callers speaking another
// language. A search that found nothing needs no rewording.
function foundPassages(output: Record<string, unknown>): boolean {
  return output.outcome === "found" && Array.isArray(output.matches) && output.matches.length > 0;
}

/** Keeps a commentary or thinking append inside OpenAI's 500-token limit, in any script. */
export function fitToAppend(value: string): string {
  return countKnowledgeTokens(value) > MAX_ANSWER_TOKENS ? trimToTokens(value, MAX_ANSWER_TOKENS) : value;
}

function trimToTokens(value: string, tokens: number): string {
  let end = value.length;
  while (end > 0 && countKnowledgeTokens(value.slice(0, end)) > tokens) end = Math.floor(end * 0.85);
  const cut = value.slice(0, end);
  const sentence = cut.lastIndexOf(". ");
  return `${sentence > cut.length / 2 ? cut.slice(0, sentence + 1) : cut}…`;
}

const FORMATTERS: Partial<Record<ToolName, Formatter>> = {
  getBusinessServices: (_input, output) => {
    const services = Array.isArray(output.services) ? output.services as ServiceFact[] : [];
    if (!services.length) {
      // What the knowledge base says the business offers goes back to the agent to word.
      const knowledge = typeof output.knowledge === "object" && output.knowledge !== null ? output.knowledge as Record<string, unknown> : {};
      return foundPassages(knowledge) ? undefined : "The business hasn't listed its services.";
    }
    return `Services the business offers:\n${describeServices(services, MAX_DIRECT_ANSWER_CHARS - 200)}`;
  },
  getBusinessHours: (_input, output) => {
    const timezone = text(output.timezone);
    const weekly = Array.isArray(output.weekly) ? output.weekly as string[] : [];
    if (!timezone || output.configured !== true) return "The business hasn't set its opening hours.";
    const closures = Array.isArray(output.upcomingClosures) ? (output.upcomingClosures as UpcomingClosure[]).slice(0, 5) : [];
    return [
      `Opening hours (${timezone}). It is now ${text(output.now) ?? "unknown"}, and the business is ${output.openNow === true ? "open" : "closed"} right now.`,
      ...weekly,
      closures.length ? `Upcoming closures: ${closures.map((closure) => describeClosure(closure, timezone)).join("; ")}.` : "",
    ].filter(Boolean).join("\n");
  },
  takeMessage: (input, output) => {
    if (output.ok !== true) return undefined;
    const message = text(input.message)?.replace(/[.!?]+$/, "");
    return `The message is saved for the team${message ? `: "${message}"` : ""}. The team will follow up.`;
  },
  requestAppointment: (input, output) => {
    if (output.ok !== true) return undefined;
    const details = [text(input.serviceName), text(input.preferredTime)].filter(Boolean).join(", ");
    return `The appointment request is saved for the team${details ? ` (${details})` : ""}. The team will contact the caller to confirm the time.`;
  },
  // The appointment stays booked until the team acts, so the answer says so.
  requestAppointmentCancellation: (input, output) => {
    if (output.ok !== true) return undefined;
    const details = [text(input.serviceName), text(input.appointmentStartsAt)].filter(Boolean).join(", ");
    return `The cancellation request is saved for the team${details ? ` (${details})` : ""}. The appointment is still booked until the team cancels it, and the team will confirm with the caller.`;
  },
  // The worker takes the PIN from the keypad and tells GPT-Live the outcome.
  requestKeypadPasscode: (_input, output) => (output.ok === true ? "The caller has to type their PIN on the phone keypad, then press the pound key. It's checked as they type it, and you'll be told whether it was accepted." : undefined),
  endCall: (_input, output) => (output.ok === true ? CALL_ENDING : undefined),
  // The REFER waits until GPT-Live has said this, so it goes out at once.
  transferCall: (_input, output) => {
    if (output.ok !== true || output.transferring !== true) return undefined;
    const employee = text(output.employeeName);
    return employee ? `The call is being transferred to ${employee} now.` : "The call is being transferred to a person at the business now.";
  },
  searchKnowledge: (_input, output) => (output.outcome === "unavailable" || foundPassages(output) ? undefined : NO_KNOWLEDGE),
  // On a LobbyStack browser call on 2026-12-01, the agent knew who a
  // self-hoster pays but not one detail, and the caller heard only that the
  // business had nothing. The part it knew now comes first.
  saveUnansweredQuestion: (input, output) => {
    if (output.ok !== true) return undefined;
    const answered = text(input.answeredPart);
    const question = text(input.question)?.replace(/[.!?]+$/, "");
    return answered ? `${answered}\n\nThe business's information doesn't answer the rest${question ? `: "${question}"` : ""}.` : NOT_ANSWERED;
  },
};

// Direct answers that say the business doesn't have the information. GPT-Live
// offers to take a message after one, unless it already did on the call.
const UNANSWERED: Partial<Record<ToolName, (output: Record<string, unknown>) => boolean>> = {
  searchKnowledge: (output) => output.outcome !== "unavailable" && !foundPassages(output),
  getBusinessServices: (output) => !Array.isArray(output.services) || output.services.length === 0,
  getBusinessHours: (output) => !text(output.timezone) || output.configured !== true,
  saveUnansweredQuestion: (output) => output.ok === true,
};

/** Whether a step's direct answer says the business doesn't have the information asked for. */
export function directAnswerIsUnanswered(step: DirectAnswerStep | undefined): boolean {
  return (step?.toolResults ?? []).some((result) => {
    const unanswered = UNANSWERED[result.toolName as ToolName];
    return unanswered !== undefined && typeof result.output === "object" && result.output !== null && unanswered(result.output as Record<string, unknown>);
  });
}

/**
 * The answer for a step whose every tool call succeeded with a direct-answer
 * tool, or undefined when the agent still needs a model step: another tool was
 * called, a tool failed or refused, or the step called no tools.
 */
export function directToolAnswer(step: DirectAnswerStep | undefined): string | undefined {
  if (!step?.toolCalls.length) return undefined;
  const answers: string[] = [];
  for (const call of step.toolCalls) {
    const formatter = FORMATTERS[call.toolName as ToolName];
    const result = step.toolResults.find((item) => item.toolCallId === call.toolCallId);
    if (!formatter || !result || typeof result.output !== "object" || result.output === null) return undefined;
    const input = typeof result.input === "object" && result.input !== null ? result.input as Record<string, unknown> : {};
    const answer = formatter(input, result.output as Record<string, unknown>);
    if (!answer) return undefined;
    if (!answers.includes(answer)) answers.push(answer);
  }
  // Several lookups in one step could pass the append limit together; keep
  // the answers that fit, in order.
  const kept: string[] = [];
  for (const answer of answers) {
    if (kept.length && countKnowledgeTokens([...kept, answer].join("\n\n")) > MAX_ANSWER_TOKENS) break;
    kept.push(answer);
  }
  return fitToAppend(kept.join("\n\n"));
}
