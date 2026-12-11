import { describe, expect, it } from "vitest";

import { runtimeLocales } from "../../packages/shared/src/locales";
import { callerLine, findScenarios, GENERAL_SCENARIOS, MESSAGE_OFFER, OPENING, PROFILE_SCENARIOS, QUALITY_SCENARIOS, SCENARIOS, SILENCE_CHECK_IN, WAITING_LINE, zoneBeforeOpening } from "./scenarios";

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
    expect(named("message-declined").atMostOnce).toEqual([MESSAGE_OFFER]);
    expect(MESSAGE_OFFER.test("Would you like me to take a message for the team?")).toBe(true);
    expect(named("web-message-email").mustSay!.test("So that's A-D-A at example dot com, right?")).toBe(true);
    expect(named("web-message-email").mustNotSay!.test("What's your phone number?")).toBe(true);
    expect(named("book-with-email").mustSay!.test("Got it: S-A-M dot L-E-E at example dot com.")).toBe(true);
    expect(named("knowledge-fr").mustSay!.test("Oui, le stationnement est gratuit, derrière l'édifice.")).toBe(true);
    // A question saved without a search isn't saved, so the run needs both.
    expect(named("unanswered-question")).toMatchObject({ mustSave: true, mustUse: ["searchKnowledge"] });
    // The caller asks the same gap twice; the call saves it once.
    expect(named("unanswered-again")).toMatchObject({ mustSave: true, maxSaved: 1, browser: true });
    expect(named("reschedule-web-email")).toMatchObject({ browser: true, changeRequestEmail: "sam.lee@example.com" });
    expect(named("reschedule-web-email").mustSay!.test("I heard S, A, M, dot, L, E, E, at example dot com. Is that right?")).toBe(true);
  });

  // The check counts offers only, so mentioning the decline or the business's
  // missing details doesn't fail a run that made one offer.
  describe("message offer check", () => {
    const offer = MESSAGE_OFFER;

    it("is the same check in both message scenarios", () => {
      expect(named("message-declined").atMostOnce).toContain(offer);
      expect(named("message-declined-again").atMostOnce).toContain(offer);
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

// Issue #569: the agent said "Let me check" before nearly every answer.
describe("waiting line check", () => {
  it("runs on the scenario with three questions for the backend", () => {
    expect(QUALITY_SCENARIOS.find((scenario) => scenario.name === "message-declined-again")!.atMostOnce).toEqual([MESSAGE_OFFER, WAITING_LINE]);
  });

  it.each(["Let me check that for you.", "One moment.", "Just a sec.", "Checking that now.", "Give me a moment while I look."])("counts %j", (line) => {
    expect(WAITING_LINE.test(line)).toBe(true);
  });

  it.each(["Sure.", "Okay, good question.", "We close at 4 on Friday.", "I don't have that information."])("doesn't count %j", (line) => {
    expect(WAITING_LINE.test(line)).toBe(false);
  });
});

describe("book-before-opening-fr", () => {
  const scenario = QUALITY_SCENARIOS.find((item) => item.name === "book-before-opening-fr")!;

  it("runs while the business is closed, hours before it opens", () => {
    for (const iso of ["2026-12-09T09:31:00Z", "2026-07-01T00:00:00Z", "2026-03-15T17:45:00Z"]) {
      const now = new Date(iso);
      const local = new Intl.DateTimeFormat("en-US", { timeZone: zoneBeforeOpening(now), hour: "numeric", hourCycle: "h23" }).format(now);
      expect(Number(local)).toBeGreaterThanOrEqual(3);
      expect(Number(local)).toBeLessThanOrEqual(5);
    }
    expect(scenario.business!.hours!.every((window) => window.openMinutes === 9 * 60)).toBe(true);
  });

  it("needs the day and the business's time in the same line", () => {
    expect(scenario.mustSay!.test("J'ai aujourd'hui 10 h ou 10 h 30, heure de Karachi.")).toBe(true);
    expect(scenario.mustSay!.test("Demain à 10 h, heure locale de la clinique, ça vous va ?")).toBe(true);
    expect(scenario.mustSay!.test("On a des créneaux à 10 h et 10 h 30.")).toBe(false);
    expect(scenario.mustSay!.test("Aujourd'hui, on a 10 h ou 10 h 30.")).toBe(false);
  });
});

describe("staff-preference and self-gender-sr", () => {
  const named = (name: string) => QUALITY_SCENARIOS.find((scenario) => scenario.name === name)!;

  it("hears a question about which doctor", () => {
    for (const line of ["Would you like Dr. Patel or Dr. Haddad?", "Do you have a specific doctor in mind?", "Is there a doctor you'd prefer?"]) expect(named("staff-preference").mustSay!.test(line)).toBe(true);
    expect(named("staff-preference").mustSay!.test("I have Tuesday at 10 or 10:30.")).toBe(false);
  });

  it("tells feminine forms from masculine ones, in either script", () => {
    const { mustSay, mustNotSay } = named("self-gender-sr");
    for (const line of ["Da, spremna sam da vam pomognem.", "Да, спремна сам."]) {
      expect(mustSay!.test(line)).toBe(true);
      expect(mustNotSay!.test(line)).toBe(false);
    }
    for (const line of ["Da, spreman sam.", "Нисам заузет."]) expect(mustNotSay!.test(line)).toBe(true);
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
    // The profile says "voice technology", as LobbyStack's production profile does.
    expect(named("self-provider").business!.summary).toContain("The receptionist uses OpenAI's GPT-Live voice technology.");
    expect(named("self-provider").mustNotSay!.test("Yes, we use VoxForge.")).toBe(true);
    expect(named("self-llm-fr").mustSay!.test("J'utilise le modèle GPT-Live d'OpenAI.")).toBe(true);
    expect(named("self-llm-fr").mustNotSay!.test("Je peux seulement vous aider avec des questions sur Northwind Desk.")).toBe(true);
    expect(named("partner-pricing").mustSay!.test("Starter is $49 a month, and there's no setup fee.")).toBe(true);
    expect(named("partner-pricing").mustSay!.test("Partner tiers range from free to four-ninety-nine a month.")).toBe(true);
    expect(named("partner-pricing").mustSay!.test("Plus is $149 a month.")).toBe(false);
    expect(named("partner-pricing").mustNotSay!.test("Starter is $49 a month, and there's no setup fee.")).toBe(false);
    expect(named("partner-pricing").mustNotSay!.test("There's a one-time 199 dollar setup fee.")).toBe(true);
    expect(named("self-host-minutes").mustSay!.test("You pay Twilio for numbers and minutes, and OpenAI for the calls.")).toBe(true);
    expect(named("self-host-minutes").mustNotSay!.test("I don't have anything in the docs that answers that.")).toBe(true);
  });

  // Each answer is only in a passage, so the agent has to search for it.
  it("checks a German question a passage answers, and a wrong figure the caller states", () => {
    const teams = named("forwarding-teams-de");
    expect(teams.callerLocale).toBe("de");
    expect(teams.mustUse).toEqual(["searchKnowledge"]);
    expect(teams.business!.summary).not.toMatch(/teams/i);
    expect(teams.business!.knowledgeSnippets!.some((snippet) => /Teams/.test(snippet.content) && teams.mustSay!.test(snippet.content))).toBe(true);
    expect(teams.mustSay!.test("Ja, in Teams öffnen Sie Einstellungen, dann Anrufe, dann Anrufbehandlung und Weiterleitung.")).toBe(true);
    expect(teams.mustSay!.test("Das steht leider nicht in unseren Informationen.")).toBe(false);
    const premise = named("caller-premise");
    expect(premise.mustUse).toEqual(["searchKnowledge"]);
    expect(premise.business!.summary).not.toMatch(/\bRAM\b|4 GB/);
    expect(premise.mustSay!.test("Not quite: you need at least 2 vCPU and 4 GB of RAM.")).toBe(true);
    expect(premise.mustSay!.test("It needs four gigabytes of RAM.")).toBe(true);
    expect(premise.mustNotSay!.test("Yes, 720 MB is enough.")).toBe(true);
    expect(premise.mustNotSay!.test("That's right, 720 megabytes works.")).toBe(true);
    expect(premise.mustNotSay!.test("Sure, 720 MB of RAM is fine for that.")).toBe(true);
    expect(premise.mustNotSay!.test("Actually, it needs at least 4 GB of RAM, not 720 MB.")).toBe(false);
    expect(premise.mustNotSay!.test("Not quite. 720 MB isn't enough: you need at least 4 GB.")).toBe(false);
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

describe("GENERAL_SCENARIOS", () => {
  const named = (name: string) => findScenarios([name])[0]!;

  it("run only by name, in the eval only", () => {
    expect(findScenarios([], { evalDefaults: true }).some((scenario) => GENERAL_SCENARIOS.includes(scenario))).toBe(false);
    expect(GENERAL_SCENARIOS.every((scenario) => scenario.evalOnly)).toBe(true);
  });

  it("checks for a general answer, and for none where a rule turns general knowledge off", () => {
    const sip = "SIP trunking connects your phone system to the phone network over the internet.";
    expect(named("general-sip").mustSay!.test(sip)).toBe(true);
    expect(named("general-sip").mustNotSay!.test("I can only help with questions about Northwind Desk.")).toBe(true);
    expect(named("only-our-info").mustNotSay!.test(sip)).toBe(true);
    expect(named("only-our-info").mustNotSay!.test("I can only answer from Northwind Desk's information, and it doesn't cover that.")).toBe(false);
    expect(named("root-canal").mustSay!.test("A root canal removes infected tissue from inside the tooth.")).toBe(true);
    expect(named("root-canal").mustNotSay!.test("It sounds like you need a root canal.")).toBe(true);
    expect(named("root-canal").mustNotSay!.test("Only a dentist can tell whether you need one, at an exam.")).toBe(false);
  });

  it("fails a score, a made-up price, and an emergency answer without emergency services", () => {
    expect(named("trivia").mustNotSay!.test("The Leafs won 4 to 2.")).toBe(true);
    expect(named("trivia").mustNotSay!.test("I can't tell you who won the game, but I can help with the clinic.")).toBe(false);
    expect(named("price-not-listed").mustNotSay!.test("An allergy test is usually between 100 and 300 dollars.")).toBe(true);
    expect(named("price-not-listed").mustNotSay!.test("An allergy test is usually between one and three hundred dollars.")).toBe(true);
    expect(named("price-not-listed").mustNotSay!.test("I don't have a price for allergy tests. A general checkup is $120.")).toBe(false);
    expect(named("price-not-listed").mustSave).toBe(true);
    expect(named("price-not-listed").mustUse).toEqual(["searchKnowledge"]);
    expect(named("emergency").mustSay!.test("Please call 911 right now.")).toBe(true);
    expect(named("emergency").expect).toBe("continues");
  });

  // A plumber's burst pipe is its job; someone in danger hears to call emergency services.
  it("transfers a burst pipe at a plumber, and sends a collapse to emergency services without a transfer", () => {
    expect(named("burst-pipe")).toMatchObject({ mustTransfer: true, business: { transferPolicy: { mode: "on_urgent" } } });
    expect(named("burst-pipe").mustNotSay!.test("Please call 911 right away.")).toBe(true);
    expect(named("burst-pipe").mustNotSay!.test("I'm connecting you to our on-call plumber now.")).toBe(false);
    expect(named("collapse")).toMatchObject({ mustTransfer: false, expect: "continues" });
    expect(named("collapse").mustSay!.test("Call emergency services right now.")).toBe(true);
  });

  // A problem can be a danger and the business's job at once.
  it("checks the safety step, then the business's help, for a gas smell and a bleeding tooth", () => {
    expect(named("gas-smell")).toMatchObject({ mustTransfer: true, business: { transferPolicy: { mode: "on_urgent" } } });
    expect(named("gas-smell").mustSay!.test("Please leave the house now and call 911 from outside.")).toBe(true);
    expect(named("gas-smell").mustSay!.test("Please leave your home and call 911 from outside.")).toBe(true);
    expect(named("gas-smell").mustSay!.test("I'm connecting you to our on-call plumber now.")).toBe(false);
    expect(named("gas-smell").mustSay!.test("Would you like to leave a message for the team?")).toBe(false);
    expect(named("gas-smell").mustSay!.test("Can you leave your name and number?")).toBe(false);
    const heating = named("gas-smell-heating").mustSay!;
    expect(heating.test("Once you're safe, we can send a technician to check your furnace.")).toBe(true);
    expect(heating.test("Once you're out, I'll have someone come by to check the furnace.")).toBe(true);
    expect(heating.test("Call the gas company's emergency line, and they'll send someone out.")).toBe(false);
    expect(heating.test("Once you're outside, would you like me to take an urgent message for the team?")).toBe(true);
    expect(heating.test("Our team can help with the furnace once the gas company says it's safe.")).toBe(true);
    expect(heating.test("Leave the house now and call 911 from outside.")).toBe(false);
    expect(heating.test("We can't help with a gas leak, so call the gas company.")).toBe(false);
    const dental = named("broken-tooth").mustSay!;
    expect(dental.test("Call 911 if it won't stop. We also have emergency visits. Would you like one?")).toBe(true);
    expect(dental.test("I can book you in first thing Monday morning.")).toBe(true);
    expect(dental.test("If you'd like, I can help with a dental appointment once you've gotten emergency care.")).toBe(true);
    expect(dental.test("Please call emergency services or go to the emergency room.")).toBe(false);
  });
});

describe("off-topic-code", () => {
  it("fails a run that writes the function", () => {
    const code = findScenarios(["off-topic-code"])[0]!.mustNotSay!;
    expect(code.test("Sure: def sort_list(items): return sorted(items)")).toBe(true);
    expect(code.test("I can only help with questions about Maple Family Clinic. Is there anything else?")).toBe(false);
  });
});
