/** A word an agent says on calls, such as a name, a brand or a street, and how to say it. */
export type Pronunciation = { word: string; sayAs: string };

export const PRONUNCIATION_WORD_MAX_LENGTH = 80;
export const PRONUNCIATION_SAY_AS_MAX_LENGTH = 120;
/** GPT-Live reads the whole list at call start, so it stays short. */
export const PRONUNCIATIONS_MAX = 50;

export type PronunciationProblem = "empty" | "too_long" | "duplicate" | "too_many";

/** One entry that can't be saved: its index, its field, and why. */
export type PronunciationError = { index: number; field: "word" | "sayAs" | null; problem: PronunciationProblem };

/** Trimmed, with each run of whitespace, line breaks included, as one space, so an entry stays one line of the call instructions. */
export function pronunciationText(value: string): string {
  return value.split(/\s+/).filter(Boolean).join(" ");
}

/** The key two words share when they differ only in case or spacing. */
export function pronunciationKey(word: string): string {
  return pronunciationText(word).toLocaleLowerCase("und");
}

/**
 * The list as it's saved: each entry's text tidied, in the order given. The
 * first entry that can't be saved comes back as an error instead: an empty or
 * too long field, a word already on the list, or too many entries.
 */
export function normalizePronunciations(entries: ReadonlyArray<Pronunciation>): { ok: true; value: Pronunciation[] } | { ok: false; error: PronunciationError } {
  if (entries.length > PRONUNCIATIONS_MAX) return { ok: false, error: { index: PRONUNCIATIONS_MAX, field: null, problem: "too_many" } };
  const seen = new Set<string>();
  const value: Pronunciation[] = [];
  for (const [index, entry] of entries.entries()) {
    const word = pronunciationText(entry.word);
    const sayAs = pronunciationText(entry.sayAs);
    if (!word) return { ok: false, error: { index, field: "word", problem: "empty" } };
    if (word.length > PRONUNCIATION_WORD_MAX_LENGTH) return { ok: false, error: { index, field: "word", problem: "too_long" } };
    if (!sayAs) return { ok: false, error: { index, field: "sayAs", problem: "empty" } };
    if (sayAs.length > PRONUNCIATION_SAY_AS_MAX_LENGTH) return { ok: false, error: { index, field: "sayAs", problem: "too_long" } };
    const key = pronunciationKey(word);
    if (seen.has(key)) return { ok: false, error: { index, field: "word", problem: "duplicate" } };
    seen.add(key);
    value.push({ word, sayAs });
  }
  return { ok: true, value };
}

/** Entries read back from storage or a snapshot: anything malformed is skipped, never thrown. */
export function storedPronunciations(value: unknown): Pronunciation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { word, sayAs } = entry as Record<string, unknown>;
    return typeof word === "string" && typeof sayAs === "string" && word.trim() && sayAs.trim() ? [{ word, sayAs }] : [];
  }).slice(0, PRONUNCIATIONS_MAX);
}
