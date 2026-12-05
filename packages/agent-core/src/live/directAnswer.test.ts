import { describe, expect, it } from "vitest";

import { directAnswerIsUnanswered, directToolAnswer, type DirectAnswerStep } from "./directAnswer";

function step(...results: Array<{ toolName: string; input?: Record<string, unknown>; output?: unknown }>): DirectAnswerStep {
  return {
    toolCalls: results.map((result, index) => ({ toolCallId: `call_${index}`, toolName: result.toolName })),
    toolResults: results.flatMap((result, index) => (result.output === undefined ? [] : [{ toolCallId: `call_${index}`, toolName: result.toolName, input: result.input ?? {}, output: result.output }])),
  };
}

const hours = {
  timezone: "America/Toronto",
  now: "Wednesday 2:15 PM",
  openNow: true,
  configured: true,
  weekly: ["Sunday: closed", "Monday: 9:00 AM to 5:00 PM", "Saturday: closed"],
  upcomingClosures: [{ from: "2026-12-24T14:00:00.000Z", to: "2026-12-27T14:00:00.000Z", reason: "Holidays" }],
};

describe("directToolAnswer", () => {
  it("states the hours, whether the business is open now, and closures in its timezone", () => {
    expect(directToolAnswer(step({ toolName: "getBusinessHours", output: hours }))).toBe([
      "Opening hours (America/Toronto). It is now Wednesday 2:15 PM, and the business is open right now.",
      "Sunday: closed",
      "Monday: 9:00 AM to 5:00 PM",
      "Saturday: closed",
      "Upcoming closures: Dec 24, 9:00 AM to Dec 27, 9:00 AM (Holidays).",
    ].join("\n"));
  });

  it("states that the business has no hours or services set", () => {
    expect(directToolAnswer(step({ toolName: "getBusinessHours", output: { ...hours, configured: false } }))).toMatch(/hasn't set its opening hours/);
    expect(directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [] } }))).toMatch(/hasn't listed its services/);
  });

  it("drops service descriptions rather than cut the list short", () => {
    const services = Array.from({ length: 30 }, (_, index) => ({ name: `Service ${index + 1}`, durationMinutes: 30, description: "A long description of what the visit covers and who it suits.".repeat(2) }));
    const answer = directToolAnswer(step({ toolName: "getBusinessServices", output: { services } }))!;
    expect(answer).toContain("- Service 1 (30 min): A long description");
    expect(answer).toContain("- Service 30 (30 min)");
    expect(answer).not.toContain("- Service 30 (30 min):");
  });

  it("confirms a saved appointment request and an ending call", () => {
    expect(directToolAnswer(step({ toolName: "requestAppointment", input: { serviceName: "General Checkup", preferredTime: "Tuesday morning" }, output: { ok: true, inboxItemId: "inbox_1" } })))
      .toBe("The appointment request is saved for the team (General Checkup, Tuesday morning). The team will contact the caller to confirm the time.");
    expect(directToolAnswer(step({ toolName: "endCall", output: { ok: true } }))).toBe("The call is ending.");
  });

  it("says a cancellation request leaves the appointment booked until the team acts", () => {
    expect(directToolAnswer(step({ toolName: "requestAppointmentCancellation", input: { callerName: "Alex", serviceName: "General Checkup", appointmentStartsAt: "2026-10-12T15:00" }, output: { ok: true, cancelled: false } })))
      .toBe("The cancellation request is saved for the team (General Checkup, 2026-10-12T15:00). The appointment is still booked until the team cancels it, and the team will confirm with the caller.");
    expect(directToolAnswer(step({ toolName: "requestAppointmentCancellation", output: { ok: false, reason: "Ask for the name the appointment was booked under." } }))).toBeUndefined();
  });

  // The REFER waits for GPT-Live to announce the transfer, so the answer can't wait for a model step.
  it("announces a transfer at once, and leaves a refused one to the model", () => {
    expect(directToolAnswer(step({ toolName: "transferCall", input: { callerRequested: true, urgent: false }, output: { ok: true, transferring: true } }))).toBe("The call is being transferred to a person at the business now.");
    expect(directToolAnswer(step({ toolName: "transferCall", input: { callerRequested: true, urgent: false, employeeName: "ana" }, output: { ok: true, transferring: true, employeeName: "Ana Petrović" } }))).toBe("The call is being transferred to Ana Petrović now.");
    expect(directToolAnswer(step({ toolName: "transferCall", output: { ok: false, reason: "Transfers aren't allowed right now. Offer to take a message." } }))).toBeUndefined();
  });

  // GPT-Live asks for the PIN at once, so the caller isn't kept waiting for a model step.
  it("has GPT-Live ask for the keypad PIN once the check starts, and leaves a refused one to the model", () => {
    expect(directToolAnswer(step({ toolName: "requestKeypadPasscode", input: { verificationId: "ver_1" }, output: { ok: true, waitingForKeypad: true } }))).toBe("The caller has to type their PIN on the phone keypad, then press the pound key. It's checked as they type it, and you'll be told whether it was accepted.");
    expect(directToolAnswer(step({ toolName: "requestKeypadPasscode", output: { ok: false, reason: "The call can't take a PIN right now, so the change can't be verified." } }))).toBeUndefined();
  });

  it("leaves refusals, failures, other tools and plain replies to the model", () => {
    expect(directToolAnswer(step({ toolName: "requestAppointment", output: { ok: false, reason: "Ask for a callback number first." } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "takeMessage" }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [] } }, { toolName: "findAvailability", output: { ok: true, openings: [] } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "searchKnowledge", output: { outcome: "unavailable", matches: [] } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "findAvailability", output: { ok: true, openings: [] } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "bookAppointment", output: { ok: true } }))).toBeUndefined();
    expect(directToolAnswer({ toolCalls: [], toolResults: [] })).toBeUndefined();
    expect(directToolAnswer(undefined)).toBeUndefined();
  });

  // Raw passages fit about one at a time and kept the page's language, so the agent writes the answer.
  it("leaves knowledge passages to the agent to write the answer from", () => {
    const matches = Array.from({ length: 6 }, (_, index) => ({ title: `Page ${index + 1}`, text: "Plans start at $30 a month." }));
    expect(directToolAnswer(step({ toolName: "searchKnowledge", output: { outcome: "found", matches } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [], knowledge: { outcome: "found", matches } } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [], knowledge: { outcome: "not_found", matches: [] } } }))).toMatch(/hasn't listed its services/);
    expect(directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [], knowledge: { outcome: "unavailable", matches: [] } } }))).toMatch(/hasn't listed its services/);
  });

  it("states that the knowledge base has nothing", () => {
    expect(directToolAnswer(step({ toolName: "searchKnowledge", output: { outcome: "not_found", matches: [] } }))).toBe("The business's knowledge base has nothing on this question.");
  });

  it("states that the business's information doesn't answer a question the agent saved", () => {
    expect(directToolAnswer(step({ toolName: "saveUnansweredQuestion", input: { question: "Which license is it under?" }, output: { ok: true } }))).toBe("The business's information doesn't answer this question.");
  });

  // On a LobbyStack browser call on 2026-12-01, the caller heard only that the business had nothing, though it knew part of the answer.
  it("gives the part of the answer the agent had before the part it saved", () => {
    const saved = step({ toolName: "saveUnansweredQuestion", input: { question: "Does self-hosting go through SIP trunking?", answeredPart: "Self-hosting has no license fee. You pay Twilio for numbers and minutes, and OpenAI for the calls." }, output: { ok: true } });
    expect(directToolAnswer(saved)).toBe("Self-hosting has no license fee. You pay Twilio for numbers and minutes, and OpenAI for the calls.\n\nThe business's information doesn't answer the rest: \"Does self-hosting go through SIP trunking\".");
    expect(directAnswerIsUnanswered(saved)).toBe(true);
    expect(directToolAnswer(step({ toolName: "saveUnansweredQuestion", input: { question: "Which license is it under?", answeredPart: "  " }, output: { ok: true } }))).toBe("The business's information doesn't answer this question.");
  });

  // OpenAI's GPT-Live guide: commentary is spoken in GPT-Live's own words, so
  // it carries facts; what to do with them lives in the live instructions.
  it("hands GPT-Live facts, never instructions about what to say", () => {
    const answers = [
      directToolAnswer(step({ toolName: "getBusinessHours", output: hours })),
      directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [{ name: "Checkup", durationMinutes: 30 }] } })),
      directToolAnswer(step({ toolName: "getBusinessServices", output: { services: [] } })),
      directToolAnswer(step({ toolName: "searchKnowledge", output: { outcome: "not_found", matches: [] } })),
      directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back" }, output: { ok: true } })),
      directToolAnswer(step({ toolName: "endCall", output: { ok: true } })),
    ];
    for (const answer of answers) expect(answer).not.toMatch(/\b(Tell the caller|Say |Offer to|Answer the caller)/);
  });

  it("answers several direct tools in one step together", () => {
    const answer = directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back about billing." }, output: { ok: true } }, { toolName: "endCall", output: { ok: true } }));
    expect(answer).toBe("The message is saved for the team: \"Call back about billing\". The team will follow up.\n\nThe call is ending.");
  });
});

// GPT-Live offers a message after an answer that says the business doesn't know.
describe("directAnswerIsUnanswered", () => {
  it("counts a saved unanswered question, a search that found nothing, and unset hours or services", () => {
    expect(directAnswerIsUnanswered(step({ toolName: "saveUnansweredQuestion", output: { ok: true } }))).toBe(true);
    expect(directAnswerIsUnanswered(step({ toolName: "searchKnowledge", output: { outcome: "empty", matches: [] } }))).toBe(true);
    expect(directAnswerIsUnanswered(step({ toolName: "getBusinessHours", output: { configured: false } }))).toBe(true);
    expect(directAnswerIsUnanswered(step({ toolName: "getBusinessServices", output: { services: [] } }))).toBe(true);
  });

  it("doesn't count a save that failed, or an answer the business has", () => {
    expect(directAnswerIsUnanswered(step({ toolName: "saveUnansweredQuestion", output: { ok: false, reason: "Not saved: the search failed." } }))).toBe(false);
    expect(directAnswerIsUnanswered(step({ toolName: "getBusinessHours", output: hours }))).toBe(false);
    expect(directAnswerIsUnanswered(step({ toolName: "searchKnowledge", output: { outcome: "unavailable", matches: [] } }))).toBe(false);
  });
});
