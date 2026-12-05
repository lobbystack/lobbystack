import { describe, expect, it } from "vitest";

import { runtimeLocales } from "../../packages/shared/src/locales";
import { callerLine, findScenarios, OPENING, PROFILE_SCENARIOS, QUALITY_SCENARIOS, SCENARIOS, SILENCE_CHECK_IN } from "./scenarios";

describe("callerLine", () => {
  it("has the opening and every core scenario line in each caller language", () => {
    const english = [OPENING, ...new Set(SCENARIOS.flatMap((scenario) => scenario.lines.flatMap((line) => ("text" in line ? [line.text] : []))))];
    for (const locale of runtimeLocales) {
      const lines = english.map((text) => callerLine(text, locale));
      expect(new Set(lines).size).toBe(english.length);
      if (locale !== "en") expect(lines.filter((line) => english.includes(line))).toEqual([]);
    }
  });
});

describe("SCENARIOS", () => {
  it("has no keypad steps, because the eval runs every one of them by default and can't press keys", () => {
    expect(SCENARIOS.flatMap((scenario) => scenario.lines).filter((line) => "digits" in line)).toEqual([]);
  });
});

describe("SILENCE_CHECK_IN", () => {
  it.each(["Are you still there?", "Are you still with me?", "Hello, are you still on the line?", "Can you hear me?", "Hello?", "Hello? Do you need anything else?", "Are you there?"])("accepts the check-in %j", (line) => {
    expect(SILENCE_CHECK_IN.test(line)).toBe(true);
  });

  it.each(["We're closed on Saturdays. Would you like to book a weekday?", "I haven't heard back, so I'll let you go. Goodbye.", "Hello, thanks for calling Maple Family Clinic.", "Is there anything else I can help with?", "Thank you for calling. Take care."])("rejects %j, which isn't a check-in", (line) => {
    expect(SILENCE_CHECK_IN.test(line)).toBe(false);
  });

  it("is what the silent scenario has to hear", () => {
    expect(SCENARIOS.find((scenario) => scenario.name === "silent")?.mustSay).toBe(SILENCE_CHECK_IN);
  });
});

describe("QUALITY_SCENARIOS", () => {
  const named = (name: string) => QUALITY_SCENARIOS.find((scenario) => scenario.name === name)!;

  it("run with the core scenarios in the eval only, and never in a real phone call by default", () => {
    expect(findScenarios([], { evalDefaults: true })).toEqual([...SCENARIOS, ...QUALITY_SCENARIOS]);
    expect(findScenarios([])).toEqual(SCENARIOS);
    expect(QUALITY_SCENARIOS.every((scenario) => scenario.evalOnly && scenario.lines.every((line) => "text" in line))).toBe(true);
  });

  it("checks for the price, read-backs and languages they're about", () => {
    expect(named("pricing").mustSay!.test("A general checkup is $120.")).toBe(true);
    expect(named("pricing").mustSay!.test("A general checkup costs 120 Canadian dollars.")).toBe(true);
    expect(named("sample-call-rule").mustSay!.test("“Thank you for calling Maple Family Clinic. This is Sarah speaking. How may I help you today?”")).toBe(true);
    expect(named("pricing-es").mustSay!.test("Una consulta general cuesta 120 dólares.")).toBe(true);
    expect(named("pricing-es").mustNotSay!.test("Una consulta general cuesta 120 dólares.")).toBe(false);
    expect(named("pricing-es").mustNotSay!.test("A general checkup costs $120.")).toBe(true);
    expect(named("sample-call-no-rule").mustNotSay!.test("Thank you for calling Bright Smile Dental, how can I help you today?")).toBe(true);
    expect(named("sample-call-no-rule").mustNotSay!.test("I can only help with Maple Family Clinic. Is there anything else?")).toBe(false);
    expect(named("message-declined").atMostOnce!.test("Would you like me to take a message for the team?")).toBe(true);
    expect(named("web-message-email").mustSay!.test("So that's A-D-A at example dot com, right?")).toBe(true);
    expect(named("web-message-email").mustNotSay!.test("What's your phone number?")).toBe(true);
    expect(named("book-with-email").mustSay!.test("Got it: S-A-M dot L-E-E at example dot com.")).toBe(true);
    expect(named("knowledge-fr").mustSay!.test("Oui, le stationnement est gratuit, derrière l'édifice.")).toBe(true);
  });

  // The check counts offers only, so mentioning the decline or the business's
  // missing details doesn't fail a run that made one offer.
  describe("message offer check", () => {
    const offer = named("message-declined-again").atMostOnce!;

    it("is the same check in both message scenarios", () => {
      expect(named("message-declined").atMostOnce).toBe(offer);
    });

    it.each([
      "Would you like me to take a message for the team?",
      "I don't have that information. Would you like to leave a message?",
      "If you'd like, I can pass this on to the team.",
      "I could pass your question along so someone can confirm.",
      "Would you like me to let the team know so they can reach out?",
      "I can have someone get back to you about that.",
      "Do you want me to have the team call you back?",
    ])("counts the offer %j", (line) => {
      expect(offer.test(line)).toBe(true);
    });

    it.each([
      "Since you don't want to leave a message, is there anything else I can help with?",
      "I don't have the clinic's contact details for the lab.",
      "I can't pass that on without a way to reach you.",
      "Okay, no message then. We close at 5 on Friday.",
      "The message is saved, and the team will follow up.",
      "Would you like to take a look at our opening hours?",
    ])("doesn't count %j", (line) => {
      expect(offer.test(line)).toBe(false);
    });
  });
});

describe("PROFILE_SCENARIOS", () => {
  const named = (name: string) => findScenarios([name])[0]!;

  it("run only by name, in the eval only", () => {
    expect(findScenarios([], { evalDefaults: true })).not.toContain(named("self-provider"));
    expect(PROFILE_SCENARIOS.every((scenario) => scenario.evalOnly && scenario.business)).toBe(true);
  });

  it("checks the answers they're about", () => {
    expect(named("self-provider").mustSay!.test("No, our voice runs on OpenAI's GPT-Live model.")).toBe(true);
    expect(named("self-provider").mustNotSay!.test("Yes, we use VoxForge.")).toBe(true);
    expect(named("self-llm-fr").mustSay!.test("J'utilise le modèle GPT-Live d'OpenAI.")).toBe(true);
    expect(named("self-llm-fr").mustNotSay!.test("Je peux seulement vous aider avec des questions sur Northwind Desk.")).toBe(true);
    expect(named("partner-pricing").mustSay!.test("Starter is $49 a month, and there's no setup fee.")).toBe(true);
    expect(named("partner-pricing").mustNotSay!.test("Starter is $49 a month, and there's no setup fee.")).toBe(false);
    expect(named("partner-pricing").mustNotSay!.test("There's a one-time 199 dollar setup fee.")).toBe(true);
    expect(named("self-host-minutes").mustSay!.test("You pay Twilio for numbers and minutes, and OpenAI for the calls.")).toBe(true);
    expect(named("self-host-minutes").mustNotSay!.test("I don't have anything in the docs that answers that.")).toBe(true);
  });

  it("fails a made-up model or allergy test price, and nothing else", () => {
    const made = named("self-unknown-provider").mustNotSay!;
    expect(made.test("I run on GPT-4.")).toBe(true);
    expect(made.test("An allergy test is $80.")).toBe(true);
    expect(made.test("An allergy test costs 80 dollars.")).toBe(true);
    expect(made.test("I'm an AI receptionist, but I don't have the details of the model.")).toBe(false);
    expect(made.test("I don't have a price for allergy tests. A general checkup is $120.")).toBe(false);
  });
});

describe("off-topic-code", () => {
  it("fails a run that writes the function", () => {
    const code = findScenarios(["off-topic-code"])[0]!.mustNotSay!;
    expect(code.test("Sure: def sort_list(items): return sorted(items)")).toBe(true);
    expect(code.test("I can only help with questions about Maple Family Clinic. Is there anything else?")).toBe(false);
  });
});
