import { describe, expect, it } from "vitest";

import { directToolAnswer, type DirectAnswerStep } from "./directAnswer";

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
  it("confirms a saved message, a saved appointment request and an ending call", () => {
    expect(directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back about billing." }, output: { ok: true } })))
      .toBe("The message is saved for the team: \"Call back about billing\". The team will follow up.");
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
    // A gas smell at a plumber: the caller hears to get out before the transfer.
    expect(directToolAnswer(step({ toolName: "transferCall", input: { callerRequested: false, urgent: true, safetyStep: "Leave the house now and call 911 from outside" }, output: { ok: true, transferring: true } }))).toBe("Safety step for the caller first: Leave the house now and call 911 from outside. The call is being transferred to a person at the business now.");
    // A step that ends a sentence keeps its own mark: a question doesn't become "?.".
    expect(directToolAnswer(step({ toolName: "transferCall", input: { callerRequested: false, urgent: true, safetyStep: "Can you get everyone outside right now?" }, output: { ok: true, transferring: true } }))).toBe("Safety step for the caller first: Can you get everyone outside right now? The call is being transferred to a person at the business now.");
    expect(directToolAnswer(step({ toolName: "transferCall", input: { callerRequested: false, urgent: true, safetyStep: "Get out of the house now!" }, output: { ok: true, transferring: true } }))).toBe("Safety step for the caller first: Get out of the house now! The call is being transferred to a person at the business now.");
  });

  // GPT-Live asks for the PIN at once, so the caller isn't kept waiting for a model step.
  it("has GPT-Live ask for the keypad PIN once the check starts, and leaves a refused one to the model", () => {
    expect(directToolAnswer(step({ toolName: "requestKeypadPasscode", input: { verificationId: "ver_1" }, output: { ok: true, waitingForKeypad: true } }))).toBe("The caller has to type their PIN on the phone keypad, then press the pound key. It's checked as they type it, and you'll be told whether it was accepted.");
    expect(directToolAnswer(step({ toolName: "requestKeypadPasscode", output: { ok: false, reason: "The call can't take a PIN right now, so the change can't be verified." } }))).toBeUndefined();
  });

  // Answered as they were, an empty search said "nothing" to a general
  // question, and a services list came back instead of a booking. The model
  // answers from a lookup, from the business facts, or from general knowledge.
  it("leaves every lookup to the model, whatever it found", () => {
    const matches = Array.from({ length: 6 }, (_, index) => ({ title: `Page ${index + 1}`, text: "Plans start at $30 a month." }));
    for (const lookup of [
      step({ toolName: "getBusinessHours", output: hours }),
      step({ toolName: "getBusinessHours", output: { ...hours, configured: false } }),
      step({ toolName: "getBusinessServices", output: { services: [{ name: "Checkup", durationMinutes: 30 }] } }),
      step({ toolName: "getBusinessServices", output: { services: [] } }),
      step({ toolName: "searchKnowledge", output: { outcome: "found", matches } }),
      step({ toolName: "searchKnowledge", output: { outcome: "empty", matches: [] } }),
      step({ toolName: "searchKnowledge", output: { outcome: "unavailable", matches: [] } }),
    ]) expect(directToolAnswer(lookup)).toBeUndefined();
  });

  // After saving, the agent writes the reply with the part of the answer it has.
  it("leaves the reply after a saved question to the model", () => {
    expect(directToolAnswer(step({ toolName: "saveUnansweredQuestion", input: { question: "Does self-hosting go through SIP trunking?" }, output: { ok: true } }))).toBeUndefined();
  });

  it("leaves refusals, failures, other tools and plain replies to the model", () => {
    expect(directToolAnswer(step({ toolName: "requestAppointment", output: { ok: false, reason: "Ask for a callback number first." } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "takeMessage" }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back" }, output: { ok: true } }, { toolName: "findAvailability", output: { ok: true, openings: [] } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "findAvailability", output: { ok: true, openings: [] } }))).toBeUndefined();
    expect(directToolAnswer(step({ toolName: "bookAppointment", output: { ok: true } }))).toBeUndefined();
    expect(directToolAnswer({ toolCalls: [], toolResults: [] })).toBeUndefined();
    expect(directToolAnswer(undefined)).toBeUndefined();
  });

  // OpenAI's GPT-Live guide: commentary is spoken in GPT-Live's own words, so
  // it carries facts; what to do with them lives in the live instructions.
  it("hands GPT-Live facts, never instructions about what to say", () => {
    const answers = [
      directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back" }, output: { ok: true } })),
      directToolAnswer(step({ toolName: "requestAppointment", input: { serviceName: "Checkup" }, output: { ok: true } })),
      directToolAnswer(step({ toolName: "endCall", output: { ok: true } })),
    ];
    for (const answer of answers) expect(answer).not.toMatch(/\b(Tell the caller|Say |Offer to|Answer the caller)/);
  });

  it("answers several direct tools in one step together", () => {
    const answer = directToolAnswer(step({ toolName: "takeMessage", input: { message: "Call back about billing." }, output: { ok: true } }, { toolName: "endCall", output: { ok: true } }));
    expect(answer).toBe("The message is saved for the team: \"Call back about billing\". The team will follow up.\n\nThe call is ending.");
  });
});
