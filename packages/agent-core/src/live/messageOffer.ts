import { z } from "zod";

// Callers who turned down a message heard the offer again after each question
// the agent couldn't answer. Every delegated request runs on its own, and
// instructions alone didn't stop it. So on calls the agent returns its next
// step as a separate field, says whether that step is a message offer, and the
// controller drops a repeated one before GPT-Live hears it. The flags come
// from the model, not from matching its words, so this works in every caller
// language.

/** What the agent returns for each delegated request on a live call. */
export const LIVE_ANSWER_SCHEMA = z.object({
  answer: z.string().describe("What to tell the caller: the relevant facts and the request's current status, in a few short plain sentences with no markdown, lists or URLs. Leave out the next step, and never put an offer to take a message here."),
  nextStep: z.string().describe("The next step to offer the caller, in one short sentence, or an empty string when there is none."),
  nextStepOffersMessage: z.boolean().describe("True when nextStep offers to take a message, to pass the question on, or to have the team get back to the caller."),
  callerDeclinedMessage: z.boolean().describe("True when the caller turned down an offer to take a message anywhere in the conversation."),
  callerAskedForTeam: z.boolean().describe("True when the caller's most recent request is to leave a message or to reach the team."),
});

export type LiveAnswer = z.infer<typeof LIVE_ANSWER_SCHEMA>;

/** Added to what GPT-Live hears once a message was offered; its instructions say not to offer another. */
export const MESSAGE_ALREADY_OFFERED = "A message was already offered on this call.";

/** The structured answer, or undefined when the agent returned none, such as for a direct tool answer. */
export function liveAnswer(output: unknown): LiveAnswer | undefined {
  const parsed = LIVE_ANSWER_SCHEMA.safeParse(output);
  return parsed.success && parsed.data.answer.trim() ? parsed.data : undefined;
}

/**
 * What GPT-Live hears for a structured answer, and whether a message has been
 * offered on the call once it has. A message offer is kept only when none was
 * made or declined yet, or when the caller asked to leave a message or to
 * reach the team.
 */
export function composeLiveAnswer(reply: LiveAnswer, messageOffered: boolean): { text: string; messageOffered: boolean } {
  const offered = messageOffered || reply.callerDeclinedMessage;
  const nextStep = reply.nextStep.trim();
  const keepNextStep = nextStep !== "" && (!reply.nextStepOffersMessage || !offered || reply.callerAskedForTeam);
  const offersNow = keepNextStep && reply.nextStepOffersMessage;
  const note = offered && !offersNow && !reply.callerAskedForTeam ? MESSAGE_ALREADY_OFFERED : "";
  return { text: [reply.answer.trim(), keepNextStep ? nextStep : "", note].filter(Boolean).join(" "), messageOffered: offered || offersNow };
}

/** A plain answer, such as one read from a tool result, with the note once a message was offered. */
export function withMessageOfferNote(text: string, messageOffered: boolean): string {
  return messageOffered ? `${text} ${MESSAGE_ALREADY_OFFERED}` : text;
}
