import { describe, expect, it } from "vitest";

import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "../../shared/src/linearTime.testing";
import { withoutProfileHedges } from "./profileHedges";

describe("withoutProfileHedges", () => {
  it("states a fact the profile credited to its sources, and keeps the rest of the line", () => {
    expect(withoutProfileHedges("The receptionist answers in the caller’s language; the sources describe support for 70+ languages."))
      .toBe("The receptionist answers in the caller’s language; it supports 70+ languages.");
    expect(withoutProfileHedges("According to the website, Starter is $30/month or $288/year.")).toBe("Starter is $30/month or $288/year.");
    expect(withoutProfileHedges("Pro includes 500 minutes, according to the sources, then $0.18/minute.")).toBe("Pro includes 500 minutes, then $0.18/minute.");
    expect(withoutProfileHedges("The sources state that numbers are sold in the United States, Canada and Puerto Rico.")).toBe("Numbers are sold in the United States, Canada and Puerto Rico.");
    expect(withoutProfileHedges("The UK and Australia are described as countries being added.")).toBe("The UK and Australia are countries being added.");
  });

  it("drops a sentence that only says something isn't in the sources, and keeps the prices beside it", () => {
    const line = "White-label partners pay $149/mo for Essentials, $249/mo for Plus, or $449/mo for Pro, plus a one-time $199 setup fee. Partners set their own client prices. Tier-specific allowances are not specified here. Self-hosted white-label use has no license fee.";
    expect(withoutProfileHedges(line)).toBe("White-label partners pay $149/mo for Essentials, $249/mo for Plus, or $449/mo for Pro, plus a one-time $199 setup fee. Partners set their own client prices. Self-hosted white-label use has no license fee.");
    expect(withoutProfileHedges("Parking:\nNo information is available about parking.\n\nHours vary.")).toBe("Parking:\n\nHours vary.");
  });

  it("keeps what a business says about itself, such as prices it doesn't list online", () => {
    const profile = "Plans and prices:\nQuotes are not listed online; call for one.\nExtra minutes cost $0.20 each, e.g. on busy days.";
    expect(withoutProfileHedges(profile)).toBe(profile);
  });

  it("reads French, Spanish and Serbian phrasings", () => {
    expect(withoutProfileHedges("Selon les sources, le forfait Starter coûte 30 $ par mois. Les plafonds par palier ne sont pas précisés ici.")).toBe("Le forfait Starter coûte 30 $ par mois.");
    expect(withoutProfileHedges("Según las fuentes, el plan Pro cuesta 100 $ al mes. Los límites no se especifican aquí.")).toBe("El plan Pro cuesta 100 $ al mes.");
    expect(withoutProfileHedges("Prema izvorima, Starter košta 30 $ mesečno. Ograničenja nisu navedeni ovde.")).toBe("Starter košta 30 $ mesečno.");
  });

  it("reads a long adversarial profile in linear time", () => {
    for (const profile of [
      (size: number) => "according to the sources, ".repeat(size),
      (size: number) => "the sources describe support for ".repeat(size),
      (size: number) => `${"a".repeat(size)}.`,
      (size: number) => ". ".repeat(size),
      (size: number) => "not specified her".repeat(size),
    ]) expectLinearTime({ input: profile, run: withoutProfileHedges });
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
