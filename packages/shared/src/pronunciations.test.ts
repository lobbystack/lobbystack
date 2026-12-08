import { describe, expect, it } from "vitest";

import { PRONUNCIATION_SAY_AS_MAX_LENGTH, PRONUNCIATION_WORD_MAX_LENGTH, PRONUNCIATIONS_MAX, normalizePronunciations, storedPronunciations } from "./pronunciations";

describe("normalizePronunciations", () => {
  it("trims each field and keeps each entry on one line", () => {
    expect(normalizePronunciations([{ word: "  Nguyen ", sayAs: "win\n  (one syllable)\t" }])).toEqual({ ok: true, value: [{ word: "Nguyen", sayAs: "win (one syllable)" }] });
  });

  it("keeps the order given", () => {
    const list = [{ word: "Zoë", sayAs: "ZOH-ee" }, { word: "Arbutus", sayAs: "ar-BYOO-tus" }];
    expect(normalizePronunciations(list)).toEqual({ ok: true, value: list });
  });

  it("refuses an empty or blank field", () => {
    expect(normalizePronunciations([{ word: "   ", sayAs: "x" }])).toEqual({ ok: false, error: { index: 0, field: "word", problem: "empty" } });
    expect(normalizePronunciations([{ word: "Lyon", sayAs: "lee-OHN" }, { word: "Leigh", sayAs: " \n " }])).toEqual({ ok: false, error: { index: 1, field: "sayAs", problem: "empty" } });
  });

  it("refuses a field that's too long", () => {
    expect(normalizePronunciations([{ word: "a".repeat(PRONUNCIATION_WORD_MAX_LENGTH + 1), sayAs: "x" }])).toMatchObject({ ok: false, error: { field: "word", problem: "too_long" } });
    expect(normalizePronunciations([{ word: "a", sayAs: "x".repeat(PRONUNCIATION_SAY_AS_MAX_LENGTH + 1) }])).toMatchObject({ ok: false, error: { field: "sayAs", problem: "too_long" } });
    // Spacing that tidies away doesn't count.
    expect(normalizePronunciations([{ word: ` ${"a".repeat(PRONUNCIATION_WORD_MAX_LENGTH)} `, sayAs: "x" }]).ok).toBe(true);
  });

  it("refuses the same word twice, whatever its case or spacing", () => {
    expect(normalizePronunciations([{ word: "Château Marmont", sayAs: "sha-TOH" }, { word: " château  MARMONT", sayAs: "other" }])).toEqual({ ok: false, error: { index: 1, field: "word", problem: "duplicate" } });
  });

  it("refuses too many entries", () => {
    const list = Array.from({ length: PRONUNCIATIONS_MAX + 1 }, (_, index) => ({ word: `word ${index}`, sayAs: "x" }));
    expect(normalizePronunciations(list)).toMatchObject({ ok: false, error: { problem: "too_many" } });
    expect(normalizePronunciations(list.slice(0, PRONUNCIATIONS_MAX)).ok).toBe(true);
  });

  it("runs in linear time on hostile spacing", () => {
    const started = performance.now();
    normalizePronunciations([{ word: `${" \t".repeat(40_000)}x`, sayAs: `y${"\n ".repeat(40_000)}` }]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("storedPronunciations", () => {
  it("skips anything malformed instead of throwing", () => {
    expect(storedPronunciations(null)).toEqual([]);
    expect(storedPronunciations({ word: "x" })).toEqual([]);
    expect(storedPronunciations([null, "x", { word: "Kyiv" }, { word: "Kyiv", sayAs: 3 }, { word: " ", sayAs: "x" }, { word: "Kyiv", sayAs: "KEE-iv" }])).toEqual([{ word: "Kyiv", sayAs: "KEE-iv" }]);
  });
});
