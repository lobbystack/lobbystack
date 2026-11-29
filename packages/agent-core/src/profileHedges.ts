// The profile writer is told to state facts plainly, yet it still writes
// lines such as "the sources describe support for 70+ languages" or "Tier
// allowances are not specified here.". This removes those after generation,
// without another model call. It reads the profile with plain string scans,
// no regular expressions, since its text comes from crawled pages.

/**
 * Phrases that credit a fact to the sources, each with what replaces it.
 * Matched without regard to case; an empty replacement drops the phrase, and
 * the sentence's first letter is capitalized again when it led it.
 */
const ATTRIBUTIONS: ReadonlyArray<readonly [string, string]> = [
  // English
  ["according to the sources, ", ""],
  ["according to the website, ", ""],
  ["according to its website, ", ""],
  ["according to the documents, ", ""],
  ["as described in the sources, ", ""],
  ["as stated in the sources, ", ""],
  [", according to the sources", ""],
  [", according to the website", ""],
  [", according to the documents", ""],
  [", as described in the sources", ""],
  ["the sources say that ", ""],
  ["the sources state that ", ""],
  ["the sources mention that ", ""],
  ["the website says that ", ""],
  ["the website states that ", ""],
  ["the sources describe support for ", "it supports "],
  ["the sources mention support for ", "it supports "],
  ["the website describes support for ", "it supports "],
  [" is described as ", " is "],
  [" are described as ", " are "],
  // French
  ["selon les sources, ", ""],
  ["d'après les sources, ", ""],
  ["selon le site web, ", ""],
  ["selon le site, ", ""],
  ["les sources indiquent que ", ""],
  ["les sources précisent que ", ""],
  // Spanish
  ["según las fuentes, ", ""],
  ["de acuerdo con las fuentes, ", ""],
  ["según el sitio web, ", ""],
  ["las fuentes indican que ", ""],
  ["las fuentes mencionan que ", ""],
  // Serbian (Latin)
  ["prema izvorima, ", ""],
  ["prema sajtu, ", ""],
  ["izvori navode da ", ""],
];

/** Phrases that mark a sentence saying only that something isn't in the sources. Such a sentence goes. */
const NOTHING_STATED = [
  // English
  "not specified here", "isn't specified here", "aren't specified here",
  "not listed here", "isn't listed here", "aren't listed here",
  "not mentioned here", "isn't mentioned here",
  "not specified in the sources", "not listed in the sources", "not mentioned in the sources", "not stated in the sources",
  "the sources don't say", "the sources do not say", "the sources don't specify", "the sources do not specify",
  "no information is available", "no information is given",
  // French
  "n'est pas précisé ici", "ne sont pas précisés ici", "ne sont pas précisées ici", "n'est pas indiqué ici", "ne sont pas indiqués ici",
  "les sources ne précisent pas", "les sources n'indiquent pas", "aucune information n'est disponible",
  // Spanish
  "no se especifica aquí", "no se especifican aquí", "no se indica aquí", "no se mencionan aquí", "no se menciona aquí",
  "las fuentes no indican", "las fuentes no especifican", "no hay información disponible",
  // Serbian (Latin)
  "nije navedeno ovde", "nisu navedeni ovde", "nije precizirano ovde", "izvori ne navode", "nema dostupnih informacija",
];

/** The text lowercased one character at a time with curly apostrophes made straight, so its indexes match the original's. */
function fold(text: string): string {
  let folded = "";
  for (const character of text) {
    const lower = character === "’" ? "'" : character.toLowerCase();
    // A character whose lowercase is longer keeps its case, so positions still line up.
    folded += lower.length === character.length ? lower : character;
  }
  return folded;
}

/** The sentences of one line, each with the spaces after it, split after ".", "!" or "?" followed by a space. */
function sentences(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if ((character === "." || character === "!" || character === "?") && (line[index + 1] === " " || index + 1 === line.length)) {
      let end = index + 1;
      while (line[end] === " ") end += 1;
      parts.push(line.slice(start, end));
      start = end;
      index = end - 1;
    }
  }
  if (start < line.length) parts.push(line.slice(start));
  return parts;
}

/** The sentence with each attribution replaced, and its first letter capitalized again when a replacement led it. */
function withoutAttributions(sentence: string): string {
  let text = sentence;
  // One pass per phrase, each building its result in pieces, so many matches stay linear.
  for (const [phrase, replacement] of ATTRIBUTIONS) {
    const folded = fold(text);
    let found = folded.indexOf(phrase);
    if (found === -1) continue;
    const pieces: string[] = [];
    let last = 0;
    let written = false;
    let capitalizeNext = false;
    const write = (piece: string) => {
      if (!piece) return;
      if (capitalizeNext) { piece = piece[0]!.toUpperCase() + piece.slice(1); capitalizeNext = false; }
      pieces.push(piece);
      if (piece.trim()) written = true;
    };
    while (found !== -1) {
      write(text.slice(last, found));
      // A phrase that led the sentence leaves its replacement, or the words after it, capitalized.
      if (!written) {
        if (replacement) write(replacement[0]!.toUpperCase() + replacement.slice(1));
        else capitalizeNext = true;
      } else write(replacement);
      last = found + phrase.length;
      found = folded.indexOf(phrase, last);
    }
    write(text.slice(last));
    text = pieces.join("");
  }
  return text;
}

/**
 * The profile without lines that credit its facts to the sources or say only
 * that something isn't in them. A sentence that only says something isn't
 * specified goes; a sentence that credits a fact keeps the fact. A line left
 * empty goes, while blank lines between sections stay.
 */
export function withoutProfileHedges(profile: string): string {
  const lines: string[] = [];
  for (const line of profile.split("\n")) {
    if (line.trim() === "") {
      lines.push(line);
      continue;
    }
    const kept = sentences(line).filter((sentence) => {
      const folded = fold(sentence);
      return !NOTHING_STATED.some((phrase) => folded.includes(phrase));
    }).map(withoutAttributions);
    const joined = kept.join("").trimEnd();
    if (joined.trim()) lines.push(joined);
  }
  return lines.join("\n");
}
