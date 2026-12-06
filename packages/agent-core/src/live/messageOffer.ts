import { z } from "zod";

// Callers who turned down a message heard the offer again after each question
// the agent couldn't answer. Every delegated request runs on its own, and
// instructions alone didn't stop it. So on calls the agent returns its next
// step as a separate field, says whether that step is a message offer, and the
// controller drops a repeated one before GPT-Live hears it. The flags come
// from the model, not from matching its words, so this works in every caller
// language.

const MESSAGE_FIELDS = {
  answer: z.string().describe("What to tell the caller: the relevant facts and the request's current status, in a few short plain sentences with no markdown, lists or URLs. Leave out the next step, and never put an offer to take a message here."),
  nextStep: z.string().describe("The next step to offer the caller, in one short sentence, or an empty string when there is none."),
  nextStepOffersMessage: z.boolean().describe("True when nextStep offers to take a message, to pass the question on, or to have the team get back to the caller. Asking for a detail of a message the caller already agreed to leave isn't an offer."),
  callerDeclinedMessage: z.boolean().describe("True when the caller turned down an offer to take a message anywhere in the conversation."),
  callerAskedForTeam: z.boolean().describe("True when the caller's most recent request is to leave a message or to reach the team."),
  callerLeavingMessage: z.boolean().describe("True when the caller agreed to leave a message, by asking or by accepting an offer, and it isn't saved yet."),
};

// The unanswered question is decided with the answer in view. Saved with a
// tool before the answer, the question went on the list even when the answer
// gave it, such as "do you use another provider?" when the facts name the one
// the business uses.
const unansweredQuestion = (teamLanguage: string) => z.string().describe(`When your answer says the business's information doesn't answer a question the caller asked about the business, that part as a short, self-contained question for the team, in ${teamLanguage}. An empty string otherwise: when the answer gives it, fully or by a plain conclusion, for a question the caller didn't ask, and for a general question or a request outside the business.`);

/** What the agent returns for each delegated request on a live call, with the question for the team in its language. */
export function liveAnswerSchema(teamLanguage: string) {
  return z.object({ ...MESSAGE_FIELDS, unansweredQuestion: unansweredQuestion(teamLanguage) });
}

/** Reads an answer. An answer without the unanswered question still reads, as from a model that left it out. */
export const LIVE_ANSWER_SCHEMA = z.object({ ...MESSAGE_FIELDS, unansweredQuestion: z.string().optional() });

export type LiveAnswer = z.infer<typeof LIVE_ANSWER_SCHEMA>;

/** Added to what GPT-Live hears once a message was offered; its instructions say not to offer another. */
export const MESSAGE_ALREADY_OFFERED = "A message was already offered on this call.";

/** The structured answer, or undefined when the agent returned none, such as for a direct tool answer. */
export function liveAnswer(output: unknown): LiveAnswer | undefined {
  const parsed = LIVE_ANSWER_SCHEMA.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

/** What the agent replied: a structured answer, plain sentences, or nothing GPT-Live can speak. */
export type LiveReply = LiveAnswer | string | undefined;

/**
 * Reads the agent's reply from the SDK's structured output or, when there is
 * none, from its text. The SDK leaves the output out when the loop stopped on
 * a step that also called a tool, and the text is then the answer as JSON. JSON
 * that isn't a live answer is never returned, so GPT-Live never reads it out.
 */
export function readLiveReply(output: unknown, text: string): LiveReply {
  const structured = liveAnswer(output);
  if (structured) return structured;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!looksLikeJson(trimmed)) return trimmed;
  return liveAnswer(parseJson(jsonBody(trimmed)));
}

function looksLikeJson(text: string): boolean {
  return text.startsWith("{") || text.startsWith("```");
}

// The JSON inside a Markdown code fence, or the text as it is.
function jsonBody(text: string): string {
  if (!text.startsWith("```")) return text;
  const start = text.indexOf("\n");
  const end = text.lastIndexOf("```");
  return start !== -1 && end > start ? text.slice(start + 1, end) : "";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * What GPT-Live hears for a structured answer, and whether a message has been
 * offered on the call once it has. A message offer is kept only when none was
 * made or declined yet, when the caller asked to leave a message or to reach
 * the team, or while the caller is leaving one: a step that asks for the
 * message's details is never dropped as a repeated offer. The text is empty
 * when nothing is left to say, such as a blank answer whose next step was a
 * repeated offer.
 */
export function composeLiveAnswer(reply: LiveAnswer, messageOffered: boolean): { text: string; messageOffered: boolean } {
  const offered = messageOffered || reply.callerDeclinedMessage;
  const wantsMessage = reply.callerAskedForTeam || reply.callerLeavingMessage;
  const nextStep = reply.nextStep.trim();
  const keepNextStep = nextStep !== "" && (!reply.nextStepOffersMessage || !offered || wantsMessage);
  const offersNow = keepNextStep && reply.nextStepOffersMessage;
  const said = [reply.answer.trim(), keepNextStep ? nextStep : ""].filter(Boolean);
  const note = said.length && offered && !offersNow && !wantsMessage ? MESSAGE_ALREADY_OFFERED : "";
  return { text: [...said, note].filter(Boolean).join(" "), messageOffered: offered || offersNow || reply.callerLeavingMessage };
}

/** A plain answer, such as one read from a tool result, with the note once a message was offered. */
export function withMessageOfferNote(text: string, messageOffered: boolean): string {
  return messageOffered ? `${text} ${MESSAGE_ALREADY_OFFERED}` : text;
}
