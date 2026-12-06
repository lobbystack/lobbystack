import { websitePageKey, websitePageKind, type WebsitePageKind } from "@lobbystack/shared";

// Approximates o200k token counts without loading the encoder, which costs
// about 70 MB of heap in every process that builds a prompt. Splits text the
// way the o200k pre-tokenizer does (words, 1-3 digit groups, symbol runs, line
// breaks), then charges one token per Han, kana or Hangul character, one per 4
// UTF-8 bytes of other words and one per 2 bytes of symbols. Charging by bytes
// makes Cyrillic, Greek, Arabic, Hebrew and Indic words cost more than Latin
// ones, as they do in o200k. Measured against o200k on 22 samples across 18
// languages, JSON and emoji, the estimate ran 1.0x to 2.2x the real count, so
// budgets keep fewer passages rather than overflowing.
const PIECE = /[\p{L}\p{M}]+|\p{N}{1,3}|[^\s\p{L}\p{M}\p{N}]+|\n+/gu;
const WORD = /^[\p{L}\p{M}]/u;
const SYMBOL = /^[^\s\p{N}]/u;
const PER_CHARACTER_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function pieceTokens(piece: string): number {
  if (WORD.test(piece)) return PER_CHARACTER_SCRIPT.test(piece) ? [...piece].length : Math.ceil(utf8Length(piece) / 4);
  if (SYMBOL.test(piece)) return Math.ceil(utf8Length(piece) / 2);
  return 1;
}

export function countKnowledgeTokens(text: string): number {
  let tokens = 0;
  for (const [piece] of text.matchAll(PIECE)) tokens += pieceTokens(piece);
  return tokens;
}

/**
 * The largest single input text-embedding-3-* accepts. The provider tokenizer
 * differs from the estimate above, so chunks keep a margin below it.
 */
export const EMBEDDING_INPUT_MAX_TOKENS = 8192;
export const EMBEDDING_INPUT_TOKEN_BUDGET = Math.floor(EMBEDDING_INPUT_MAX_TOKENS * 0.94);

/**
 * text-embedding-3-* count tokens with cl100k_base, not o200k. On Vietnamese,
 * Indic scripts and base64, cl100k needs up to 1.7 times the estimate above.
 * cl100k is a byte-level BPE, so it never needs more tokens than the text has
 * UTF-8 bytes, and an input within this many bytes fits whatever its script.
 */
export const EMBEDDING_INPUT_MAX_BYTES = 8_000;

/**
 * Splits text into pieces the embedding provider accepts as one input. It
 * cuts between words where it can and inside a word longer than the budget.
 * Every character lands in one piece, so nothing is truncated silently.
 */
export function splitToTokenBudget(text: string, maxTokens: number = EMBEDDING_INPUT_TOKEN_BUDGET): string[] {
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new Error("Invalid token budget.");
  if (countKnowledgeTokens(text) <= maxTokens) return [text];
  const atoms: Array<{ start: number; end: number; tokens: number }> = [];
  for (const match of text.matchAll(PIECE)) {
    const piece = match[0];
    const start = match.index!;
    const tokens = pieceTokens(piece);
    if (tokens <= maxTokens) {
      atoms.push({ start, end: start + piece.length, tokens });
      continue;
    }
    // One word or symbol run over the budget: cut it by characters.
    const word = WORD.test(piece);
    let runStart = 0;
    let runTokens = 0;
    for (let index = 0; index < piece.length;) {
      const character = String.fromCodePoint(piece.codePointAt(index)!);
      const cost = word ? 1 : Math.max(1, Math.ceil(utf8Length(character) / 2));
      if (runTokens > 0 && runTokens + cost > maxTokens) {
        atoms.push({ start: start + runStart, end: start + index, tokens: runTokens });
        runStart = index;
        runTokens = 0;
      }
      runTokens += cost;
      index += character.length;
    }
    atoms.push({ start: start + runStart, end: start + piece.length, tokens: runTokens });
  }
  const pieces: string[] = [];
  let pieceStart = 0;
  let pieceEnd = 0;
  let used = 0;
  for (const atom of atoms) {
    if (used > 0 && used + atom.tokens > maxTokens) {
      const piece = text.slice(pieceStart, pieceEnd).trim();
      if (piece) pieces.push(piece);
      pieceStart = pieceEnd;
      used = 0;
    }
    used += atom.tokens;
    pieceEnd = atom.end;
  }
  const tail = text.slice(pieceStart).trim();
  if (tail) pieces.push(tail);
  return pieces;
}

/**
 * Splits text into pieces of at most maxBytes UTF-8 bytes. It cuts after a
 * space or line break in the second half of a piece where it can, and between
 * two characters otherwise. Only whitespace at a cut is dropped.
 */
export function splitToByteBudget(text: string, maxBytes: number = EMBEDDING_INPUT_MAX_BYTES): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 8) throw new Error("Invalid byte budget.");
  if (utf8Length(text) <= maxBytes) return [text];
  const pieces: string[] = [];
  const push = (piece: string) => {
    const trimmed = piece.trim();
    if (trimmed) pieces.push(trimmed);
  };
  let start = 0;
  let bytes = 0;
  let breakAt = -1;
  let bytesAtBreak = 0;
  for (let index = 0; index < text.length;) {
    const character = String.fromCodePoint(text.codePointAt(index)!);
    const width = utf8Length(character);
    if (bytes + width > maxBytes) {
      // A break in the second half carries at most half the budget forward.
      const cut = breakAt > start && bytesAtBreak >= maxBytes / 2 ? breakAt : index;
      push(text.slice(start, cut));
      bytes = cut === index ? 0 : bytes - bytesAtBreak;
      start = cut;
      breakAt = -1;
    }
    bytes += width;
    index += character.length;
    if (/\s/.test(character)) {
      breakAt = index;
      bytesAtBreak = bytes;
    }
  }
  push(text.slice(start));
  return pieces;
}

export function withinKnowledgeBudget<T>(items: T[], budget: number, render: (item: T) => string): T[] {
  const selected: T[] = [];
  let used = 0;
  for (const item of items) {
    const size = countKnowledgeTokens(render(item) + "\n");
    if (used + size > budget) continue;
    selected.push(item);
    used += size;
  }
  return selected;
}

/** Tokens one knowledge lookup may hand the agent, evidence and snippets together. */
export const KNOWLEDGE_SEARCH_TOKEN_BUDGET = 3000;

export type KnowledgePassage = {
  chunkId: string;
  documentId: string;
  title: string;
  content: string;
  sourceUrl: string | null;
  sourceRevision: number;
  sequence: number;
  supportingChunkIds?: string[];
};

// How much a website page's kind weighs in search. A business's pricing page
// comes first on price questions, then its product, service and solution pages, which often
// repeat a short price FAQ, then its home, about and contact pages, its blog
// posts, and API reference and changelog pages last.
const PAGE_KIND_WEIGHTS: Record<WebsitePageKind, number> = { pricing: 2, product: 1.5, general: 1.3, docs: 1.1, other: 1, blog: 0.8, reference: 0.6 };

/**
 * A passage's search weight: its website page's kind, or 1 for a file. A
 * pricing page weighs as a pricing page only on a price question, and as any
 * other page on the rest, so its plan tables don't answer "does it go through
 * a SIP trunk".
 */
export function knowledgePassageWeight(passage: Pick<KnowledgePassage, "sourceUrl">, options: { priceQuestion?: boolean } = {}): number {
  if (!passage.sourceUrl) return 1;
  const kind = websitePageKind(passage.sourceUrl);
  return kind === "pricing" && options.priceQuestion === false ? PAGE_KIND_WEIGHTS.other : PAGE_KIND_WEIGHTS[kind];
}

// The most places pricing pages take of a price question's results, so a passage both sides ranked first, such as
// "no setup fee" on a solutions page, isn't pushed out by the pricing pages' plan cards.
const PRICING_PLACES = 2;

// The most passages one page or file takes of a search's results while other
// pages matched too, so one long page can't fill every place.
const PASSAGES_PER_PAGE = 2;

/**
 * The most passages that open with the same line, such as one FAQ heading
 * that every industry page of a site repeats, a search keeps while other
 * passages matched too.
 */
export const KNOWLEDGE_PASSAGES_PER_SECTION = 2;

/** The first 200 characters of the line a passage opens with, lowercased: its section's heading for a website page. Search reads the same key. */
function sectionOf(content: string): string {
  const end = content.indexOf("\n");
  return (end === -1 ? content : content.slice(0, end)).slice(0, 200).toLowerCase();
}

// Words that ask what something costs, lowercased and without accents, in the
// interface languages and the callers' languages (see RuntimeLocale). Words
// that more often mean something else are left out, such as French "pris"
// (taken), Italian "costa" (coast) and "plan".
const PRICE_WORDS: ReadonlySet<string> = new Set([
  // English
  "cost", "costs", "costing", "price", "prices", "pricing", "priced", "pricey", "fee", "fees", "rate", "rates", "charge", "charges",
  "expensive", "cheap", "cheaper", "cheapest", "afford", "affordable", "quote", "quotes",
  // French
  "cout", "couts", "coute", "coutent", "couter", "prix", "tarif", "tarifs", "tarification", "frais", "cher", "chere", "abonnement", "forfait", "forfaits",
  // Spanish
  "precio", "precios", "cuesta", "cuestan", "costo", "costos", "coste", "costar", "tarifa", "tarifas", "cobran", "cobra", "cuota", "cuotas", "mensualidad", "caro", "barato",
  // Serbian, Latin script, and Polish
  "cena", "cene", "cenu", "cenom", "cenovnik", "cijena", "cijene", "kosta", "kostaju", "kostati", "tarife", "naknada", "naknade", "pretplata", "skupo", "jeftino", "mesecno",
  "ceny", "cennik", "koszt", "koszty", "kosztuje", "kosztuja", "opłata", "opłaty",
  // German, Dutch and Swedish
  "preis", "preise", "kosten", "kostet", "gebuhr", "gebuhren", "teuer", "prijs", "prijzen", "kost", "tarief", "tarieven", "priser", "priset", "kostar", "kostnad", "avgift", "avgifter",
  // Portuguese and Italian
  "preco", "precos", "custa", "custam", "custo", "custos", "taxa", "taxas", "mensalidade", "prezzo", "prezzi", "costano", "tariffa", "tariffe",
  // Turkish, Tagalog
  "fiyat", "fiyati", "fiyatlar", "fiyatlari", "ucret", "ucreti", "ucretler", "presyo", "magkano", "bayad", "halaga",
  // Russian and Ukrainian
  "цена", "цены", "цену", "стоимость", "стоит", "стоят", "тариф", "тарифы", "тарифи", "дорого", "ціна", "ціни", "ціну", "вартість", "коштує", "коштують",
]);
const PRICE_PHRASES: ReadonlySet<string> = new Set(["per month", "a month", "per year", "per minute", "per call", "par mois", "al mes", "por mes", "kac para", "chi phi"]);
// "How much" words, which ask a price unless a word for time follows: "combien de temps" asks how long.
const AMOUNT_WORDS: ReadonlySet<string> = new Set(["combien", "cuanto", "cuanta", "koliko", "quanto", "quanta", "wieviel", "hoeveel", "ile", "сколько", "скільки"]);
const AMOUNT_PHRASES: ReadonlySet<string> = new Set(["how much", "wie viel", "hur mycket", "ne kadar", "bao nhieu"]);
const TIME_WORDS: ReadonlySet<string> = new Set(["time", "long", "temps", "tiempo", "tempo", "vremena", "dugo", "zeit", "tijd", "tid", "czasu", "zaman", "surer", "времени", "часу"]);
const CURRENCY_SIGNS: ReadonlySet<string> = new Set(["$", "€", "£", "¥", "₺", "₽", "₴", "₫", "₱", "zł"]);
const PRICE_QUESTION_MAX_LENGTH = 2000;

/**
 * Whether a caller's question asks what something costs, read from its words
 * in one pass: a price word, a "how much" word not about time, or a currency
 * sign. Accents and case don't count, so "coûte" and "COUTE" both ask a price.
 */
export function isPriceQuestion(query: string): boolean {
  const text = query.slice(0, PRICE_QUESTION_MAX_LENGTH);
  for (const sign of CURRENCY_SIGNS) if (text.includes(sign)) return true;
  const words = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const pair = `${word} ${words[index + 1] ?? ""}`;
    if (PRICE_WORDS.has(word) || PRICE_PHRASES.has(pair)) return true;
    const amountLength = AMOUNT_WORDS.has(word) ? 1 : AMOUNT_PHRASES.has(pair) ? 2 : 0;
    // One word may sit between them, as in "combien de temps".
    if (amountLength && !TIME_WORDS.has(words[index + amountLength] ?? "") && !TIME_WORDS.has(words[index + amountLength + 1] ?? "")) return true;
  }
  return false;
}

/** Whether a passage comes from a pricing page. */
export function isPricingPassage(passage: Pick<KnowledgePassage, "sourceUrl">): boolean {
  return passage.sourceUrl !== null && websitePageKind(passage.sourceUrl) === "pricing";
}

/**
 * Fuses ranked lists by reciprocal rank, weighs each passage by its page's
 * kind, and keeps one language copy of each page: passages from `/fr/pricing`
 * drop once `/pricing` ranks higher. Each page takes at most
 * PASSAGES_PER_PAGE places, and each repeated section
 * KNOWLEDGE_PASSAGES_PER_SECTION; their further passages fill the places
 * other passages leave. Returns the top `limit`.
 *
 * Pass `priceQuestion` false for a question that isn't about price, so
 * pricing pages weigh as other pages. For a price question, pass the pricing
 * pages' passages as `pricingPages`.
 * Each scores one more first place, so they rise above other pages while the
 * lists still decide their order and which language copy stays; their order
 * in `pricingPages` breaks ties. The best pricing passage then takes first
 * place, even when it ranked below a page that both lists placed first.
 * Pricing pages take PRICING_PLACES places at most ahead of other passages
 * the keyword side matched; pass those passages' chunk ids as
 * `keywordMatches`. Without it, every other passage counts as matched.
 */
export function fuseKnowledgeRanks(lists: KnowledgePassage[][], limit = 6, options: { pricingPages?: KnowledgePassage[]; priceQuestion?: boolean; keywordMatches?: ReadonlySet<string> } = {}): KnowledgePassage[] {
  const ranked = new Map<string, { passage: KnowledgePassage; score: number }>();
  const add = (passage: KnowledgePassage, score: number) => {
    const existing = ranked.get(passage.chunkId);
    ranked.set(passage.chunkId, { passage: existing?.passage ?? passage, score: (existing?.score ?? 0) + score });
  };
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((passage, index) => {
      if (seen.has(passage.chunkId)) return;
      seen.add(passage.chunkId);
      add(passage, 1 / (60 + index + 1));
    });
  }
  const pricingOrder = new Map<string, number>();
  for (const passage of options.pricingPages ?? []) {
    if (pricingOrder.has(passage.chunkId)) continue;
    pricingOrder.set(passage.chunkId, pricingOrder.size);
    add(passage, 1 / 61);
  }
  const tieOrder = (passage: KnowledgePassage) => pricingOrder.get(passage.chunkId) ?? Infinity;
  const ordered = [...ranked.values()]
    .map(row => ({ ...row, score: row.score * knowledgePassageWeight(row.passage, options.priceQuestion === undefined ? {} : { priceQuestion: options.priceQuestion }) }))
    .sort((a, b) => b.score - a.score || tieOrder(a.passage) - tieOrder(b.passage) || a.passage.chunkId.localeCompare(b.passage.chunkId))
    .map(row => row.passage);
  const copyOf = new Map<string, string>();
  const oneCopy = ordered.filter(passage => {
    const key = passage.sourceUrl ? websitePageKey(passage.sourceUrl) : null;
    if (!key) return true;
    const documentId = copyOf.get(key) ?? passage.documentId;
    copyOf.set(key, documentId);
    return documentId === passage.documentId;
  });
  // One copy of each page is left, so its document stands for the page.
  const perPage = new Map<string, number>();
  const perSection = new Map<string, number>();
  const first: KnowledgePassage[] = [];
  const further: KnowledgePassage[] = [];
  for (const passage of oneCopy) {
    const section = sectionOf(passage.content);
    const pageCount = perPage.get(passage.documentId) ?? 0;
    const sectionCount = perSection.get(section) ?? 0;
    perPage.set(passage.documentId, pageCount + 1);
    perSection.set(section, sectionCount + 1);
    (pageCount < PASSAGES_PER_PAGE && sectionCount < KNOWLEDGE_PASSAGES_PER_SECTION ? first : further).push(passage);
  }
  let results = [...first, ...further];
  if (options.pricingPages) {
    const pricing = results.findIndex(isPricingPassage);
    if (pricing > 0) results.unshift(...results.splice(pricing, 1));
    // Pricing pages take PRICING_PLACES places at most. Their further passages wait behind the passages the
    // keyword side matched too, but not behind ones only the embedding side found: that side always returns its
    // nearest passages, related or not, and they mustn't push out the pricing pages' answer.
    let kept = 0;
    const extra: KnowledgePassage[] = [];
    const capped: KnowledgePassage[] = [];
    for (const passage of results) {
      if (isPricingPassage(passage)) {
        (kept++ < PRICING_PLACES ? capped : extra).push(passage);
        continue;
      }
      if (extra.length && options.keywordMatches && !options.keywordMatches.has(passage.chunkId)) capped.push(...extra.splice(0));
      capped.push(passage);
    }
    results = [...capped, ...extra];
  }
  return results.slice(0, limit);
}

// Stop words cover English, French, Spanish and Serbian (Latin script) function words, plus elided French articles like the "l" in "l'heure".
export function knowledgeQueryTerms(query: string): string[] {
  const stop = new Set("the a an is are what which of for in and to at on do does can you me i le la les un une de du des au aux à quel quelle quels quelles est sont dans pour et ce cette ces mon ma mes votre vos je tu vous nous il elle en sur avec cours numéro number course how much many your my we our it or with have has there any this that be from by when where who why please qui que qu quoi où ou comment quand combien y ont avez l d j s n c m t se sa nos notre leur leurs el los las del al o es qué cuál cuáles cómo como cuándo dónde cuánto cuánta cuántos cuántas por para con mi mis su sus tus lo hay este esta esto usted ustedes tiene tienen da li u na za od iz ili koji koja koje šta sta što kako gde gdje kada kad ima imate mogu može moj moja moje vaš vaša vaše vas vam ja ti vi ste kod po".split(" "));
  const normalized = query.replace(/\b(?:[A-Za-z]\.){2,}[A-Za-z]?/g, acronym => acronym.replaceAll(".", ""));
  // The stop list mixes languages, so an English "PO" or "LA" collides with a Serbian or
  // French function word. Keep short capitalized tokens unless the whole query is in capitals.
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const mixedCase = /\p{Ll}/u.test(normalized);
  const acronyms = new Set(mixedCase ? words.filter(word => word.length >= 2 && word === word.toLocaleUpperCase() && /\p{Lu}/u.test(word)).map(word => word.toLocaleLowerCase()) : []);
  return [...new Set(words.map(word => word.toLocaleLowerCase()))].filter(term => acronyms.has(term) || !stop.has(term)).slice(0, 16);
}

/**
 * A term's stem for prefix matching: an English plural or "-ing" / "-ed" off a
 * term of five or more letters, keeping four, so "trunking" finds "trunk" and
 * "minutes" finds "minute". The simple text search configuration doesn't stem.
 */
function termStem(term: string): string {
  if (term.length < 5 || !/^[a-z]+$/.test(term)) return term;
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (term.endsWith(suffix) && term.length - suffix.length >= 4) return term.slice(0, -suffix.length);
  }
  return term;
}

export function knowledgeLexicalQueries(terms: string[]): { any: string; all: string; each: string[] } {
  const each = terms.map(term => {
    // A term that lost an ending matches every word its stem starts.
    const stem = termStem(term);
    const word = stem !== term ? `${stem}:*` : term;
    // PostgreSQL retains dots in acronyms. Query both spellings without changing source text or indexes.
    return /^[a-z]{2,6}$/.test(term) ? `(${word} | ${term.split("").join(".")})` : word;
  });
  return { any: each.join(" | "), all: each.join(" & "), each };
}

// A plural always counts ("fee" finds "fees"). Other endings only count for terms of four
// or more letters and at most three extra letters ("park" finds "parking"), so "car"
// doesn't find "care".
function wordMatchesTerm(word: string, term: string): boolean {
  if (word === term || word === `${term}s` || word === `${term}es`) return true;
  return term.length >= 4 && word.startsWith(term) && word.length - term.length <= 3;
}

/** A text entry or FAQ, as the snapshot and the database hold it. */
export type KnowledgeEntry = { id: string; title: string; content: string; priority: number };

/**
 * The text an entry's embedding is made from: its title, which is an FAQ's
 * question, then its content, cut to what one embedding input holds.
 */
export function knowledgeEntryEmbeddingText(entry: Pick<KnowledgeEntry, "title" | "content">): string {
  const text = `${entry.title.trim()}\n${entry.content.trim()}`;
  return splitToByteBudget(splitToTokenBudget(text)[0] ?? text)[0] ?? text;
}

/** A passage or entry one knowledge lookup returns. Entries have no address. */
export type KnowledgeLookupMatch = { kind: "document" | "entry"; sourceId: string; title: string; text: string; url: string | null };

/**
 * The text entries and FAQs a query matches. Pasted entries are long, so one
 * shared word proves little: an entry must contain a meaningful query term
 * (see wordMatchesTerm), and two distinct terms once the query has three or
 * more. More terms matched ranks first, then higher priority.
 */
export function matchKnowledgeEntries(entries: readonly KnowledgeEntry[], query: string): KnowledgeLookupMatch[] {
  const terms = knowledgeQueryTerms(query);
  if (!terms.length) return [];
  const needed = terms.length >= 3 ? 2 : 1;
  return entries.flatMap((entry) => {
    const words = `${entry.title} ${entry.content}`.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const matched = terms.filter((term) => words.some((word) => wordMatchesTerm(word, term))).length;
    return matched >= needed ? [{ matched, priority: entry.priority, match: { kind: "entry" as const, sourceId: entry.id, title: entry.title, text: entry.content.trim(), url: null } }] : [];
  }).sort((a, b) => b.matched - a.matched || b.priority - a.priority).map(({ match }) => match);
}

// How near, in cosine distance, an entry's embedding must lie to the question's for search to offer it on meaning alone.
// On LobbyStack's benchmark, entries that answered lay within 0.29 to 0.47 and the nearest entry for other questions from 0.48 up, mostly past 0.55.
const ENTRY_DISTANCE_MAX = 0.5;

/**
 * The entries a question matches: by the words of each of its phrasings
 * (matchKnowledgeEntries) and by meaning, the entries whose embeddings lie nearest the question's, fused
 * by reciprocal rank. An entry found only by meaning must lie within
 * ENTRY_DISTANCE_MAX: the nearest entry of a business is near nothing at all
 * when no entry answers.
 */
export function rankKnowledgeEntries(entries: readonly KnowledgeEntry[], query: string | readonly string[], nearest: ReadonlyArray<{ id: string; distance: number }>): KnowledgeLookupMatch[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const scores = new Map<string, number>();
  // Each phrasing's word matches count as a list of their own.
  for (const phrasing of typeof query === "string" ? [query] : query) {
    matchKnowledgeEntries(entries, phrasing).forEach((match, index) => scores.set(match.sourceId, (scores.get(match.sourceId) ?? 0) + 1 / (60 + index + 1)));
  }
  nearest.filter((row) => row.distance <= ENTRY_DISTANCE_MAX && byId.has(row.id)).forEach((row, index) => scores.set(row.id, (scores.get(row.id) ?? 0) + 1 / (60 + index + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1] || (byId.get(b[0])!.priority - byId.get(a[0])!.priority)).map(([id]) => {
    const entry = byId.get(id)!;
    return { kind: "entry" as const, sourceId: entry.id, title: entry.title, text: entry.content.trim(), url: null };
  });
}

/**
 * One knowledge lookup's answer: the search's passages and the matching
 * entries, ranked together and kept within the token budget. Pass null for a
 * search that failed; matching entries still answer, and the outcome is
 * unavailable only with nothing to return.
 */
export function knowledgeLookupResult(evidence: { outcome: "found" | "empty" | "unavailable"; matches: KnowledgePassage[] } | null, entryMatches: KnowledgeLookupMatch[]): { outcome: "found" | "empty" | "unavailable"; matches: KnowledgeLookupMatch[] } {
  const passages = (evidence?.matches ?? []).map((match): KnowledgeLookupMatch => ({ kind: "document", sourceId: match.documentId, title: match.title, text: match.content, url: match.sourceUrl }));
  const matches = withEntriesInBudget(passages, entryMatches);
  return { outcome: matches.length ? "found" : evidence?.outcome ?? "unavailable", matches };
}

/**
 * A reranked lookup's answer: the passages and entries the reranker picked,
 * in its order, within the token budget and at most LOOKUP_MATCHES. Passages
 * the search dropped on revalidation stay out. Empty when it picked none.
 */
export function rerankedLookupResult(evidence: { outcome: "found" | "empty" | "unavailable"; matches: KnowledgePassage[] }, picked: ReadonlyArray<{ kind: "document" | "entry"; id: string }>, entries: readonly KnowledgeEntry[]): { outcome: "found" | "empty" | "unavailable"; matches: KnowledgeLookupMatch[] } {
  const passages = new Map(evidence.matches.map((passage) => [passage.chunkId, passage]));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const ordered = picked.flatMap((item): KnowledgeLookupMatch[] => {
    if (item.kind === "entry") {
      const entry = byId.get(item.id);
      return entry ? [{ kind: "entry", sourceId: entry.id, title: entry.title, text: entry.content.trim(), url: null }] : [];
    }
    const passage = passages.get(item.id);
    return passage ? [{ kind: "document", sourceId: passage.documentId, title: passage.title, text: passage.content, url: passage.sourceUrl }] : [];
  });
  let used = 0;
  const matches = ordered.filter((match) => {
    const size = countKnowledgeTokens(`${match.title}\n${match.text}\n`);
    if (used + size > KNOWLEDGE_SEARCH_TOKEN_BUDGET) return false;
    used += size;
    return true;
  }).slice(0, LOOKUP_MATCHES);
  return { outcome: matches.length ? "found" : evidence.outcome === "unavailable" ? "unavailable" : "empty", matches };
}

/** The most passages and entries one lookup returns. */
const LOOKUP_MATCHES = 6;

/**
 * Passages and entries take turns by rank, the entry first at each rank: the
 * business wrote it to answer callers. Each joins while the token budget
 * holds it, so a long pasted entry can't push a reply past the budget. At
 * most LOOKUP_MATCHES in all. An entry used to come only after six passages,
 * which left it out of nearly every search.
 */
export function withEntriesInBudget(passages: KnowledgeLookupMatch[], entries: KnowledgeLookupMatch[]): KnowledgeLookupMatch[] {
  const ranked: KnowledgeLookupMatch[] = [];
  for (let rank = 0; rank < Math.max(passages.length, entries.length); rank += 1) {
    if (entries[rank]) ranked.push(entries[rank]!);
    if (passages[rank]) ranked.push(passages[rank]!);
  }
  let used = 0;
  const kept: KnowledgeLookupMatch[] = [];
  for (const match of ranked) {
    if (kept.length === LOOKUP_MATCHES) break;
    const size = countKnowledgeTokens(`${match.title}\n${match.text}\n`);
    if (used + size > KNOWLEDGE_SEARCH_TOKEN_BUDGET) continue;
    kept.push(match);
    used += size;
  }
  return kept;
}
