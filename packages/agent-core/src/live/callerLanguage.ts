import { runtimeLocaleName, type RuntimeLocale } from "@lobbystack/shared";

// The language the caller speaks now, for the backend to answer in. A
// knowledge passage in French pulled a caller who had asked for Arabic into
// French, so the answer names the caller's language whatever the passages use.

// Scripts that name one language among the ones callers use.
const SCRIPTS: Array<[RegExp, string]> = [
  [/[؀-ۿݐ-ݿ]/gu, "Arabic"],
  [/[֐-׿]/gu, "Hebrew"],
  [/[぀-ヿ]/gu, "Japanese"],
  [/[가-힯]/gu, "Korean"],
  [/[一-鿿]/gu, "Chinese"],
  [/[฀-๿]/gu, "Thai"],
  [/[ऀ-ॿ]/gu, "Hindi"],
  [/[Ͱ-Ͽ]/gu, "Greek"],
  [/[Ѐ-ӿ]/gu, "Cyrillic"],
];

// Frequent short words, and letters only one language uses, for each
// language written in the Latin script. A letter counts double.
const LATIN: Array<{ locale: RuntimeLocale; words: string[]; letters?: RegExp }> = [
  { locale: "en", words: ["the", "and", "is", "are", "you", "your", "what", "how", "does", "can", "my", "it", "to", "of", "for", "with", "have", "this", "that", "please", "hello", "yes", "thanks", "much", "want", "need", "about"] },
  { locale: "fr", words: ["le", "la", "les", "est", "et", "vous", "je", "des", "une", "pour", "avec", "pas", "qui", "quel", "quelle", "combien", "bonjour", "oui", "merci", "votre", "mon", "c'est", "est-ce", "aussi", "comment", "voudrais"], letters: /[àâèêëîïôùûœ]/gu },
  { locale: "es", words: ["el", "los", "las", "es", "usted", "yo", "una", "para", "con", "qué", "cuánto", "cuanto", "hola", "sí", "gracias", "por", "favor", "cómo", "su", "mi", "del", "quiero", "tienen", "precio", "también"], letters: /[ñ¿¡]/gu },
  { locale: "pt", words: ["os", "você", "eu", "uma", "um", "para", "com", "não", "quanto", "olá", "obrigado", "obrigada", "sim", "do", "da", "meu", "minha", "quero", "vocês", "tem", "também"], letters: /[ãõ]/gu },
  { locale: "it", words: ["il", "gli", "è", "lei", "io", "uno", "per", "con", "non", "che", "quanto", "ciao", "grazie", "buongiorno", "mio", "vorrei", "sono", "anche", "come"] },
  { locale: "de", words: ["der", "die", "das", "ist", "und", "sie", "ich", "ein", "eine", "für", "mit", "nicht", "was", "wie", "viel", "hallo", "ja", "danke", "bitte", "kann", "haben", "mein", "auch"], letters: /[ß]/gu },
  { locale: "nl", words: ["het", "en", "ik", "een", "voor", "niet", "wat", "hoe", "veel", "dank", "alstublieft", "kan", "mijn", "graag", "jullie", "ook", "hebben"] },
  { locale: "pl", words: ["jest", "pan", "pani", "dla", "nie", "co", "jak", "ile", "dzień", "dobry", "tak", "dziękuję", "proszę", "czy", "mój", "chcę", "też"], letters: /[ąęłśźżń]/gu },
  { locale: "tr", words: ["bir", "ve", "bu", "ne", "nasıl", "kaç", "merhaba", "evet", "teşekkür", "lütfen", "için", "ile", "değil", "mi", "var", "ben", "siz"], letters: /[şğı]/gu },
  { locale: "sv", words: ["det", "är", "och", "du", "jag", "ett", "för", "med", "inte", "vad", "hur", "mycket", "hej", "tack", "kan", "min", "vill", "också"], letters: /[å]/gu },
  { locale: "tl", words: ["ang", "ng", "mga", "sa", "ay", "ako", "ikaw", "po", "opo", "salamat", "magkano", "paano", "ano", "hindi", "oo", "kumusta"] },
  { locale: "sr", words: ["je", "da", "ja", "vi", "za", "sa", "ne", "šta", "koliko", "kako", "zdravo", "hvala", "molim", "može", "moj", "imate", "li", "cena"], letters: /[čćđžš]/gu },
];

// Letters no other caller language uses, so one is enough.
const VIETNAMESE = /[ơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/u;

// Cyrillic letters only Ukrainian or Serbian use. Serbian callers speak in
// Latin script on our calls, but a transcript can come back in Cyrillic.
const UKRAINIAN = /[іїєґ]/u;
const SERBIAN_CYRILLIC = /[ђћџљњј]/u;

/** The language one caller turn is in, or undefined when it's too short or mixed to tell. */
export function turnLanguage(text: string): string | undefined {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (!letters) return undefined;
  for (const [script, name] of SCRIPTS) {
    if ((text.match(script)?.length ?? 0) * 2 < letters) continue;
    if (name !== "Cyrillic") return name;
    return UKRAINIAN.test(text) ? runtimeLocaleName("uk") : SERBIAN_CYRILLIC.test(text) ? runtimeLocaleName("sr") : runtimeLocaleName("ru");
  }
  const lower = text.toLocaleLowerCase();
  if (VIETNAMESE.test(lower)) return runtimeLocaleName("vi");
  const words = lower.match(/[\p{L}'-]+/gu) ?? [];
  const scores = LATIN.map(({ locale, words: common, letters: special }) => ({
    locale,
    score: words.filter((word) => common.includes(word)).length + 2 * (special ? lower.match(special)?.length ?? 0 : 0),
  })).sort((left, right) => right.score - left.score);
  const [best, next] = scores;
  // Two signs at least, and clearly ahead: "ok" or "yes" alone says little.
  return best && best.score >= 2 && best.score > (next?.score ?? 0) ? runtimeLocaleName(best.locale) : undefined;
}

/**
 * The language of the caller's latest turn that shows one, among their last
 * few, or `fallback`, the call's language, when none does.
 */
export function callerLanguage(callerTurns: readonly string[], fallback: string): string {
  for (const turn of callerTurns.slice(-4).reverse()) {
    const language = turnLanguage(turn);
    if (language) return language;
  }
  return fallback;
}
