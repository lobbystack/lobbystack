import { describe, expect, it } from "vitest";

import { composeLiveAnswer, liveAnswer, MESSAGE_ALREADY_OFFERED, readLiveReply, withMessageOfferNote, type LiveAnswer } from "./messageOffer";

const unanswered = (fields: Partial<LiveAnswer> = {}): LiveAnswer => ({
  answer: "The clinic doesn't list allergy testing.",
  nextStep: "Would you like me to take a message so the team can follow up?",
  nextStepOffersMessage: true,
  callerDeclinedMessage: false,
  callerAskedForTeam: false,
  callerLeavingMessage: false,
  ...fields,
});

// Callers who said no to a message heard the offer after each question the
// agent couldn't answer. The fields decide, so no wording is matched.
describe("composeLiveAnswer", () => {
  it("keeps the first message offer and remembers it", () => {
    expect(composeLiveAnswer(unanswered(), false)).toEqual({ text: "The clinic doesn't list allergy testing. Would you like me to take a message so the team can follow up?", messageOffered: true });
  });

  it("drops a second offer once one was made", () => {
    const { text, messageOffered } = composeLiveAnswer(unanswered({ answer: "The clinic doesn't list which insurers it takes." }), true);
    expect(text).toBe(`The clinic doesn't list which insurers it takes. ${MESSAGE_ALREADY_OFFERED}`);
    expect(messageOffered).toBe(true);
  });

  it("drops an offer after the caller declined one, even if no backend answer made it", () => {
    const { text, messageOffered } = composeLiveAnswer(unanswered({ callerDeclinedMessage: true }), false);
    expect(text).toBe(`The clinic doesn't list allergy testing. ${MESSAGE_ALREADY_OFFERED}`);
    expect(messageOffered).toBe(true);
  });

  it("keeps an offer when the caller asks to leave a message or to reach the team", () => {
    const { text } = composeLiveAnswer(unanswered({ answer: "Sure.", nextStep: "What would you like the team to know?", callerDeclinedMessage: true, callerAskedForTeam: true }), true);
    expect(text).toBe("Sure. What would you like the team to know?");
  });

  it("keeps a next step that isn't a message offer", () => {
    const { text, messageOffered } = composeLiveAnswer({ answer: "We're open until 5 on Friday.", nextStep: "Would you like to book a visit?", nextStepOffersMessage: false, callerDeclinedMessage: false, callerAskedForTeam: false, callerLeavingMessage: false }, false);
    expect(text).toBe("We're open until 5 on Friday. Would you like to book a visit?");
    expect(messageOffered).toBe(false);
  });

  // Once an offer was made, a step asking for the message's details, flagged
  // as an offer or not, must still reach the caller who agreed to leave one.
  it("keeps a step that collects the details of a message the caller is leaving", () => {
    const detail = composeLiveAnswer(unanswered({ answer: "Thanks.", nextStep: "Could you spell your email for me?", callerLeavingMessage: true }), true);
    expect(detail).toEqual({ text: "Thanks. Could you spell your email for me?", messageOffered: true });
    const unflagged = composeLiveAnswer(unanswered({ answer: "", nextStep: "What should the message say?", nextStepOffersMessage: false, callerLeavingMessage: true }), true);
    expect(unflagged.text).toBe("What should the message say?");
  });

  it("counts a message the caller started leaving without an offer", () => {
    expect(composeLiveAnswer(unanswered({ answer: "Sure.", nextStep: "What's your name?", nextStepOffersMessage: false, callerAskedForTeam: true, callerLeavingMessage: true }), false)).toEqual({ text: "Sure. What's your name?", messageOffered: true });
  });

  // The offer is dropped by its flag, in any language.
  it("drops a repeated offer written in another language", () => {
    const { text } = composeLiveAnswer(unanswered({ answer: "La clinique n'indique pas ses assureurs.", nextStep: "Voulez-vous laisser un message à l'équipe ?" }), true);
    expect(text).toBe(`La clinique n'indique pas ses assureurs. ${MESSAGE_ALREADY_OFFERED}`);
  });
});

describe("liveAnswer", () => {
  it("reads a structured answer and ignores anything else", () => {
    expect(liveAnswer(unanswered())).toEqual(unanswered());
    expect(liveAnswer("We're open until 5.")).toBeUndefined();
    expect(liveAnswer(undefined)).toBeUndefined();
    expect(liveAnswer({ answer: "We're open until 5." })).toBeUndefined();
  });

  // A blank answer was taken for no answer, and GPT-Live heard the raw JSON instead.
  it("reads an answer whose only content is the next step", () => {
    expect(liveAnswer(unanswered({ answer: " " }))).toEqual(unanswered({ answer: " " }));
  });
});

describe("composeLiveAnswer with a blank answer", () => {
  it("speaks the next step alone", () => {
    expect(composeLiveAnswer(unanswered({ answer: "", nextStep: "What would you like the team to know?", callerAskedForTeam: true }), true)).toEqual({ text: "What would you like the team to know?", messageOffered: true });
  });

  it("still drops a repeated offer, and leaves nothing to say", () => {
    expect(composeLiveAnswer(unanswered({ answer: " " }), true)).toEqual({ text: "", messageOffered: true });
  });
});

describe("readLiveReply", () => {
  const json = JSON.stringify(unanswered());

  it("prefers the structured output", () => {
    expect(readLiveReply(unanswered(), "ignored")).toEqual(unanswered());
  });

  // The SDK leaves the output out when the loop stopped on a step that called a tool.
  it("reads the answer from JSON text when the SDK gave no output", () => {
    expect(readLiveReply(undefined, json)).toEqual(unanswered());
    expect(readLiveReply(undefined, `\`\`\`json\n${json}\n\`\`\``)).toEqual(unanswered());
  });

  it("never returns JSON that isn't an answer", () => {
    expect(readLiveReply(undefined, '{"answer": "We\'re open until 5."}')).toBeUndefined();
    expect(readLiveReply(undefined, '{"answer": "We\'re open')).toBeUndefined();
    expect(readLiveReply(undefined, "```json\n{}")).toBeUndefined();
  });

  it("returns plain sentences as they are, and nothing for blank text", () => {
    expect(readLiveReply("We're open until 5.", " We're open until 5. ")).toBe("We're open until 5.");
    expect(readLiveReply(undefined, "  ")).toBeUndefined();
  });
});

describe("withMessageOfferNote", () => {
  it("adds the note only once a message was offered", () => {
    expect(withMessageOfferNote("The business's knowledge base has nothing on this question.", false)).toBe("The business's knowledge base has nothing on this question.");
    expect(withMessageOfferNote("The business's knowledge base has nothing on this question.", true)).toBe(`The business's knowledge base has nothing on this question. ${MESSAGE_ALREADY_OFFERED}`);
  });
});
