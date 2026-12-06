import { countKnowledgeTokens } from "@lobbystack/domain";

import type { ToolName } from "../capabilities";

// On a call, GPT-Live phrases whatever the agent hands back, so the result of
// an action needs no second model step to put it into words: a message or a
// request saved, the call ending, a transfer starting. Stopping after those
// tools saves a model round trip while the caller waits. Lookups always go
// back to the model, which answers from them, from the business facts or from
// general knowledge: answered as they were, an empty search said "nothing" to
// a general question, and a services list came back instead of a booking.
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
  // The REFER waits until GPT-Live has said this, so it goes out at once. A
  // safety step, such as leaving a house that smells of gas, comes first: no
  // second model step will say it.
  transferCall: (input, output) => {
    if (output.ok !== true || output.transferring !== true) return undefined;
    const employee = text(output.employeeName);
    const safety = text(input.safetyStep);
    return `${safety ? `Safety step for the caller first: ${/[.!?。！？]$/u.test(safety) ? safety : `${safety}.`} ` : ""}${employee ? `The call is being transferred to ${employee} now.` : "The call is being transferred to a person at the business now."}`;
  },
};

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
  // Several actions in one step could pass the append limit together; keep
  // the answers that fit, in order.
  const kept: string[] = [];
  for (const answer of answers) {
    if (kept.length && countKnowledgeTokens([...kept, answer].join("\n\n")) > MAX_ANSWER_TOKENS) break;
    kept.push(answer);
  }
  return fitToAppend(kept.join("\n\n"));
}
