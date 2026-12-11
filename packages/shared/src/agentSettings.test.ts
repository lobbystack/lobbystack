import { describe, expect, it, vi } from "vitest";

import { DEFAULT_AGENT_VOICE, agentVoiceAccentOf, agentVoiceAccents, agentVoiceGenders, agentVoiceTraits, defaultAgentVoice, isContactPasscode, isGuessableContactPasscode, isAgentVoice, normalizeAgentVoice, randomContactPasscode, agentVoices } from "./agentSettings";
import { runtimeLocales } from "./locales";

describe("isContactPasscode", () => {
  it("takes 4 to 8 digits", () => {
    expect(isContactPasscode("4806")).toBe(true);
    expect(isContactPasscode("48061397")).toBe(true);
  });

  it("refuses other lengths and anything but digits", () => {
    expect(isContactPasscode("480")).toBe(false);
    expect(isContactPasscode("480613971")).toBe(false);
    expect(isContactPasscode("48 06")).toBe(false);
    expect(isContactPasscode("4806#")).toBe(false);
    expect(isContactPasscode("٤٨٠٦")).toBe(false);
    expect(isContactPasscode("")).toBe(false);
  });
});

describe("isGuessableContactPasscode", () => {
  it("catches one digit repeated and digits in a row either way", () => {
    for (const passcode of ["0000", "77777777", "1234", "456789", "4321", "98765"]) expect(isGuessableContactPasscode(passcode)).toBe(true);
  });

  it("allows other PINs", () => {
    for (const passcode of ["2468", "1235", "0001", "480613", "9012", "1212"]) expect(isGuessableContactPasscode(passcode)).toBe(false);
  });
});

describe("randomContactPasscode", () => {
  it("makes six digits by default, or the length asked for, never a guessable one", () => {
    expect(randomContactPasscode()).toMatch(/^\d{6}$/);
    for (const length of [4, 5, 7, 8]) {
      for (let draw = 0; draw < 50; draw += 1) {
        const passcode = randomContactPasscode(length);
        expect(passcode).toHaveLength(length);
        expect(isContactPasscode(passcode) && !isGuessableContactPasscode(passcode), passcode).toBe(true);
      }
    }
  });

  it("skips half bytes above 9 and draws a guessable PIN again", () => {
    // Read as half bytes: A is skipped, 1 2 3 4 counts up so it's drawn again, then C and B are skipped.
    const draws = [[0xa1, 0x23, 0x4f, 0xff], [0x97, 0xc0, 0x5b, 0x88]];
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).set(draws.shift()!);
      return array;
    });
    try {
      expect(randomContactPasscode(4)).toBe("9705");
      expect(draws).toHaveLength(0);
    } finally {
      random.mockRestore();
    }
  });

  it("refuses a length a PIN can't have", () => {
    for (const length of [3, 9, 4.5]) expect(() => randomContactPasscode(length)).toThrow(RangeError);
  });
});

describe("agent voices", () => {
  it("defaults to marin, the voice every call used before businesses could pick one", () => {
    expect(DEFAULT_AGENT_VOICE).toBe("marin");
    expect(agentVoices).toContain(DEFAULT_AGENT_VOICE);
  });

  it("accepts only the listed voices", () => {
    expect(agentVoices.every(isAgentVoice)).toBe(true);
    for (const value of ["Marin", "nova", "", " cedar", null, undefined, 3]) expect(isAgentVoice(value)).toBe(false);
  });

  it("falls back to marin for a missing, unknown or retired voice", () => {
    expect(normalizeAgentVoice("cedar")).toBe("cedar");
    for (const value of [undefined, null, "", "nova", "MARIN", { voice: "cedar" }]) expect(normalizeAgentVoice(value)).toBe("marin");
  });

  it("measures every voice that has preview clips, and leaves the native voices added without clips unmeasured", () => {
    const unmeasured = agentVoices.filter((voice) => !agentVoiceTraits[voice]);
    expect(unmeasured.sort()).toEqual(["brise", "calandria", "compas", "destello", "flitz", "halo", "hornero", "juni", "luciernaga", "nuri", "pearl", "sillage"]);
  });

  it("knows whether each voice sounds like a woman or a man, and gives accents only from the accent list", () => {
    expect(Object.keys(agentVoiceGenders).sort()).toEqual([...agentVoices].sort());
    for (const accent of Object.values(agentVoiceAccentOf)) expect(agentVoiceAccents).toContain(accent);
    expect(agentVoiceAccentOf).toMatchObject({ brise: "fr", sillage: "fr", nuri: "de", juni: "de", flitz: "de", calandria: "es-AR", compas: "es-AR", hornero: "es-AR", luciernaga: "es-MX", destello: "es-MX", pearl: "en-AU", halo: "en-GB" });
  });

  it("accepts the native French, German and Spanish voices", () => {
    for (const voice of ["brise", "sillage", "nuri", "juni", "flitz", "calandria", "compas", "hornero", "luciernaga", "destello", "pearl", "halo"]) expect(normalizeAgentVoice(voice)).toBe(voice);
  });

  it("starts a new agent on a native voice for its language, and on marin where OpenAI has none", () => {
    expect(runtimeLocales.map((locale) => [locale, defaultAgentVoice(locale)])).toEqual(runtimeLocales.map((locale) => [locale, ({ fr: "brise", de: "nuri", es: "luciernaga", pt: "bossa" } as Record<string, string>)[locale] ?? "marin"]));
    expect(defaultAgentVoice(undefined)).toBe("marin");
    expect(defaultAgentVoice(null)).toBe("marin");
    for (const locale of runtimeLocales) expect(agentVoices).toContain(defaultAgentVoice(locale));
  });
});
