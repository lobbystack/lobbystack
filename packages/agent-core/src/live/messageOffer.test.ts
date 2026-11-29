import { describe, expect, it } from "vitest";

import { composeLiveAnswer, liveAnswer, MESSAGE_ALREADY_OFFERED, withMessageOfferNote, type LiveAnswer } from "./messageOffer";

const unanswered = (fields: Partial<LiveAnswer> = {}): LiveAnswer => ({
  answer: "The clinic doesn't list allergy testing.",
  nextStep: "Would you like me to take a message so the team can follow up?",
  nextStepOffersMessage: true,
  callerDeclinedMessage: false,
  callerAskedForTeam: false,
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
    const { text, messageOffered } = composeLiveAnswer({ answer: "We're open until 5 on Friday.", nextStep: "Would you like to book a visit?", nextStepOffersMessage: false, callerDeclinedMessage: false, callerAskedForTeam: false }, false);
    expect(text).toBe("We're open until 5 on Friday. Would you like to book a visit?");
    expect(messageOffered).toBe(false);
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
    expect(liveAnswer({ ...unanswered(), answer: " " })).toBeUndefined();
  });
});

describe("withMessageOfferNote", () => {
  it("adds the note only once a message was offered", () => {
    expect(withMessageOfferNote("The business's knowledge base has nothing on this question.", false)).toBe("The business's knowledge base has nothing on this question.");
    expect(withMessageOfferNote("The business's knowledge base has nothing on this question.", true)).toBe(`The business's knowledge base has nothing on this question. ${MESSAGE_ALREADY_OFFERED}`);
  });
});
