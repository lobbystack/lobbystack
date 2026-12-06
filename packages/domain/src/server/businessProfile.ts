import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";

import { businesses, enqueueOutbox, knowledgeChunks, knowledgeDocuments, knowledgeSnippets, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { businessSummaryEntryTitle, isWebsiteBlogPage, isWebsiteReferencePage, normalizeRuntimeLocale, websitePageKind, websitePageSegments, websitePathLanguage, withoutTrailingSlashes } from "@lobbystack/shared";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { countKnowledgeTokens } from "../knowledgeRanking";
import { BUSINESS_KNOWLEDGE_SCOPE, documentInScope, snippetInScope } from "./knowledgeScope";

import type { DomainContext } from "./context";
import { recordProductEventBestEffort } from "./productEvents";

// The worker writes the business profile with AI from the business's knowledge
// sources: what the business does, sells and charges, and the facts callers
// ask about. Every call and chat reads it. It replaced a short summary that
// left prices out and read the oldest sources first, so callers asking about
// prices heard none. The profile lives in the summary columns, which the
// previous release kept writing while it drained.
//
// Knowledge often changes in bursts (a website import indexes many pages), so
// a change schedules one regeneration a few minutes later instead of one per
// page. All changes inside the same five-minute window share one job.
const PROFILE_WINDOW_MS = 5 * 60_000;
const PROFILE_DELAY_MS = 2 * 60_000;
/** What the profile writer reads, in tokens. */
export const PROFILE_SOURCE_TOKENS = 16_000;
/**
 * The most one page gives the writer, so a long page such as a setup guide
 * can't crowd out the pages after it. A pricing page gets the most, since a
 * cut one drops plans; a site's main pages get more than its deeper pages,
 * and a docs page the least, since its opening says what it covers.
 */
export const PROFILE_PRICING_PAGE_TOKENS = 4_000;
export const PROFILE_PAGE_TOKENS = 1_200;
export const PROFILE_DEEP_PAGE_TOKENS = 600;
export const PROFILE_DOCS_PAGE_TOKENS = 400;
/** A section's deeper pages read before the docs, such as one of many near-identical industry pages. The rest go last. */
const PROFILE_DEEP_PAGES_PER_SECTION = 1;
const PROFILE_MAX_SNIPPETS = 100;
const PROFILE_MAX_DOCUMENTS = 500;
// Pages read per chunk query, in rank order.
const PROFILE_DOCUMENT_BATCH = 10;
// Changing it makes every profile out of date, as when what the writer reads changes.
const PROFILE_FINGERPRINT_VERSION = "profile-3";
/**
 * Starts every profile fingerprint, so a stored one says which format wrote
 * it. The worker's start-up list (app.list_summary_backfill_businesses, from
 * migration 0220) writes again any profile whose fingerprint lacks it, such
 * as a summary the previous release saved during a deploy.
 */
export const PROFILE_FINGERPRINT_PREFIX = "p1:";

export type BusinessProfileSource = { title: string; text: string };
export type ProfileSource = "placeholder" | "generated" | "operator";

/** Schedules a profile regeneration after knowledge changed. Call it in the same transaction as the change. */
export async function enqueueBusinessProfileRefresh(tx: DatabaseTransaction, input: { businessId: string; reason: string; now?: number }): Promise<void> {
  const now = input.now ?? Date.now();
  const window = Math.floor(now / PROFILE_WINDOW_MS);
  await enqueueOutbox(tx, {
    // The topic keeps the summary's name, so jobs queued before the profile still run.
    topic: "business.generateSummary",
    businessId: input.businessId,
    aggregateType: "business",
    aggregateId: input.businessId,
    dedupeKey: `business-summary:${input.businessId}:${window}`,
    availableAt: new Date((window + 1) * PROFILE_WINDOW_MS + PROFILE_DELAY_MS),
    payload: { businessId: input.businessId, reason: input.reason },
  });
}

// Words in a page's path or title that say what it is, in the dashboard's
// languages and the commonest other ones, without accents. The lower the
// tier, the sooner the writer reads it.
const PRICING_TIER = 0;
const PAGE_TIERS: Array<{ tier: number; words: string[] }> = [
  { tier: PRICING_TIER, words: ["pricing", "price", "prices", "plans", "plan", "tarifs", "tarif", "prix", "forfaits", "precios", "precio", "planes", "cene", "cena", "cenovnik", "paketi", "preise", "prezzi", "precos", "packages"] },
  { tier: 1, words: ["services", "service", "servicios", "usluge", "leistungen", "servizi", "servicos", "products", "product", "produits", "productos", "proizvodi", "features", "fonctionnalites", "funciones", "solutions", "soluciones", "integrations", "integraciones", "white-label", "whitelabel", "partners", "partner", "resellers", "reseller", "marque-blanche", "partenaires", "socios", "affiliate", "affiliates", "affilies", "afiliados", "referral", "referrals"] },
  { tier: 3, words: ["about", "about-us", "a-propos", "qui-sommes-nous", "nosotros", "sobre-nosotros", "o-nama", "uber-uns", "chi-siamo", "sobre", "company"] },
  { tier: 4, words: ["faq", "faqs", "questions", "preguntas", "preguntas-frecuentes", "pitanja"] },
  { tier: 5, words: ["contact", "contact-us", "contacto", "kontakt", "contatti", "contato"] },
];
const HOME_TIER = 2;
// Pages left over, read after uploads.
const OTHER_PAGE_TIER = 7;
// A docs or help site's pages, read after the main site's: they explain how
// to use the product at length, and would crowd out what it is and costs.
const DOCS_PAGE_TIER = 8;
const DOCS_HOSTS = new Set(["docs", "doc", "help", "support", "developers", "developer", "dev", "kb", "learn", "academy", "guide", "guides", "aide", "ayuda"]);

function isDocsPage(url: string): boolean {
  try {
    if (DOCS_HOSTS.has(new URL(url).hostname.toLowerCase().split(".")[0] ?? "")) return true;
  } catch {
    return false;
  }
  return websitePageKind(url) === "docs";
}
// Listings and legal pages, left out along with the blog posts the crawl's
// page kinds name, which are often about other companies' prices.
const SKIPPED_PAGE_SEGMENTS = new Set(["tag", "tags", "category", "categories", "author", "careers", "jobs", "legal", "privacy", "terms", "cookies", "cookie-policy", ".well-known"]);

/**
 * Where a website page goes in the profile's reading order, from its URL path
 * and title: pricing first, then services, the home page, about, FAQ and
 * contact, then the site's other pages, then its docs. Null leaves it out: a
 * blog post, an API reference, a legal page, or a copy in another language
 * than the business's.
 */
export function profilePageTier(input: { url: string | null; title: string; locale: string }): number | null {
  const url = input.url ?? "";
  const pathLanguage = url ? websitePathLanguage(url) : null;
  if (pathLanguage && pathLanguage !== normalizeRuntimeLocale(input.locale)) return null;
  if (url && (isWebsiteBlogPage(url) || isWebsiteReferencePage(url))) return null;
  const segments = url ? websitePageSegments(url) : [];
  if (segments.some((segment) => SKIPPED_PAGE_SEGMENTS.has(segment))) return null;
  if (url && isDocsPage(url)) return DOCS_PAGE_TIER;
  if (!segments.length) return HOME_TIER;
  const title = input.title.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const words = new Set([...segments.flatMap((segment) => [segment, ...segment.split(/[-_.]/)]), ...(title.match(/[\p{L}-]+/gu) ?? [])]);
  return PAGE_TIERS.find(({ words: tierWords }) => tierWords.some((word) => words.has(word)))?.tier ?? OTHER_PAGE_TIER;
}

// Uploaded files and documents with no URL, between the ranked pages and the rest.
const UPLOAD_TIER = 6;

/** The most a page in this tier gives the writer, in tokens, as one of the site's main pages. */
export function profilePageTokens(tier: number): number {
  return tier === PRICING_TIER ? PROFILE_PRICING_PAGE_TOKENS : PROFILE_PAGE_TOKENS;
}

type ProfileDocument = { id: string; title: string; sourceType: string; sourceUrl: string | null };

/**
 * The order the writer reads a business's pages and documents in, each with
 * the most it gives. Breadth comes first, so every kind of page gets a say
 * before any one gets more: the main site's top pages by tier (pricing,
 * products and services, home, about, FAQ, contact), then one deeper page per
 * section, then uploads, then one page per docs section in turn, overview
 * pages first, then each section's other deeper pages, such as the rest of
 * many industry pages, then the site's other pages. Import order breaks ties.
 */
export function profileReadingOrder<T extends ProfileDocument>(documents: T[], locale: string): Array<T & { tier: number; cap: number; docs: boolean }> {
  const pages = documents
    .map((document, index) => ({ document, index, tier: document.sourceType === "website" ? profilePageTier({ url: document.sourceUrl, title: document.title, locale }) : UPLOAD_TIER }))
    .filter((page): page is typeof page & { tier: number } => page.tier !== null)
    .map((page) => {
      const url = page.document.sourceUrl ?? "";
      const segments = url ? websitePageSegments(url) : [];
      let host = "";
      try { host = url ? new URL(url).host.toLowerCase().replace(/^www\./u, "") : ""; } catch { /* not a URL */ }
      return { ...page, depth: segments.length, section: `${host}/${segments[0] ?? ""}`, overview: /^(?:overview|introduction|intro|index|getting-started|quickstart)$/u.test(segments.at(-1) ?? "") };
    });
  const byRank = (left: typeof pages[number], right: typeof pages[number]) => left.tier - right.tier || left.depth - right.depth || left.index - right.index;
  const main = pages.filter((page) => page.tier <= 5);
  const top = main.filter((page) => page.depth <= 1).sort(byRank);
  const taken = new Map<string, number>();
  const deep: typeof pages = [];
  const rest: typeof pages = [];
  for (const page of main.filter((entry) => entry.depth > 1).sort(byRank)) {
    const count = taken.get(page.section) ?? 0;
    taken.set(page.section, count + 1);
    (count < PROFILE_DEEP_PAGES_PER_SECTION ? deep : rest).push(page);
  }
  const uploads = pages.filter((page) => page.tier === UPLOAD_TIER).sort(byRank);
  const other = pages.filter((page) => page.tier === OTHER_PAGE_TIER).sort(byRank);
  // One page from each docs section in turn, so a long section doesn't take them all.
  const sections = new Map<string, typeof pages>();
  for (const page of pages.filter((entry) => entry.tier === DOCS_PAGE_TIER).sort((left, right) => Number(right.overview) - Number(left.overview) || left.depth - right.depth || left.index - right.index)) {
    sections.set(page.section, [...(sections.get(page.section) ?? []), page]);
  }
  const docs: typeof pages = [];
  for (let round = 0; docs.length < [...sections.values()].reduce((sum, list) => sum + list.length, 0); round++) {
    for (const list of sections.values()) if (list[round]) docs.push(list[round]!);
  }
  const capped = (list: typeof pages, cap: (page: typeof pages[number]) => number) => list.map((page) => ({ ...page.document, tier: page.tier, cap: page.tier === PRICING_TIER ? PROFILE_PRICING_PAGE_TOKENS : cap(page), docs: page.tier === DOCS_PAGE_TIER }));
  return [
    ...capped(top, () => PROFILE_PAGE_TOKENS),
    ...capped(deep, () => PROFILE_DEEP_PAGE_TOKENS),
    ...capped(uploads, () => PROFILE_PAGE_TOKENS),
    ...capped(docs, () => PROFILE_DOCS_PAGE_TOKENS),
    ...capped(rest, () => PROFILE_DEEP_PAGE_TOKENS),
    ...capped(other, () => PROFILE_DEEP_PAGE_TOKENS),
  ];
}

/**
 * A source for the profile writer, with the tokens it costs: its parts in
 * order while they fit both `budget` and `cap`. A part too long for what's
 * left gives its first lines instead, and a line too long its first
 * sentences. Null when it's empty or not even its first sentence fits. A
 * sentence is never cut, so a price or a rule in it is never half there; a
 * page past its cap loses its last sentences.
 */
export function profileSource(title: string, parts: string[], budget: number, cap = Number.POSITIVE_INFINITY): { source: BusinessProfileSource; cost: number } | null {
  const limit = Math.min(budget, cap);
  const kept: string[] = [];
  let cost = countKnowledgeTokens(`${title}\n`);
  for (const part of parts.map((value) => value.trim()).filter(Boolean)) {
    const next = countKnowledgeTokens(`${part}\n`);
    if (cost + next <= limit) {
      kept.push(part);
      cost += next;
      continue;
    }
    const pieces = part.split("\n").map((value) => value.trim()).filter(Boolean).flatMap((line) => (cost + countKnowledgeTokens(`${line}\n`) <= limit ? [line] : line.split(/(?<=[.!?])\s+/u)));
    for (const piece of pieces) {
      const pieceCost = countKnowledgeTokens(`${piece}\n`);
      if (cost + pieceCost > limit) break;
      kept.push(piece);
      cost += pieceCost;
    }
    break;
  }
  return kept.length ? { source: { title, text: kept.join("\n") }, cost } : null;
}

/** A page address as links write it: host without www, path without a trailing slash, no query or fragment. */
function linkKey(url: string, base?: string): string | null {
  try {
    const parsed = new URL(url, base);
    if (!/^https?:$/u.test(parsed.protocol)) return null;
    return `${parsed.host.toLowerCase().replace(/^www\./u, "")}${withoutTrailingSlashes(parsed.pathname)}`;
  } catch {
    return null;
  }
}

const URL_END = new Set([")", "]", "\"", "'", "<", ">"]);
const isSpace = (character: string) => character.trim() === "";

/**
 * The link targets in a page's text, in one pass: each markdown link's
 * `](target)`, and each bare http or https address. A `](` with no `)` before
 * the next space isn't a link, though an address after it still is. Crawled
 * text is untrusted, so this scans each character a bounded number of times
 * instead of using a regular expression that can backtrack.
 */
export function profileLinkTargets(text: string): string[] {
  const targets: string[] = [];
  // No markdown link starts before this: the last open link ran into a space or the end.
  let noLinkBefore = 0;
  for (let index = 0; index < text.length;) {
    if (index >= noLinkBefore && text.startsWith("](", index)) {
      let end = index + 2;
      while (end < text.length && text[end] !== ")" && !isSpace(text[end]!)) end += 1;
      if (end < text.length && text[end] === ")" && end > index + 2) {
        targets.push(text.slice(index + 2, end));
        index = end + 1;
        continue;
      }
      noLinkBefore = end;
    }
    const scheme = text.startsWith("https://", index) ? 8 : text.startsWith("http://", index) ? 7 : 0;
    if (scheme) {
      let end = index + scheme;
      while (end < text.length && !URL_END.has(text[end]!) && !isSpace(text[end]!)) end += 1;
      if (end > index + scheme) {
        targets.push(text.slice(index, end));
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return targets;
}

/** The pages a source's text links to, absolute or relative to its own address. */
function linkedPages(text: string, base: string | null): string[] {
  return profileLinkTargets(text).map((target) => linkKey(target, base ?? undefined)).filter((key): key is string => key !== null);
}

/**
 * Picks what the writer reads, in order, within `budget` tokens: the text
 * entries whole while they fit, then the documents in reading order, each up
 * to its cap. Among docs pages, the next is the one the text read so far
 * links to most, as a site's overview and quickstart pages point at what
 * matters, such as its plans or the countries it serves; the reading order
 * breaks ties. `parts` loads the chunks of the documents asked for; it gets
 * the next few in order at once.
 */
export async function selectProfileSources<T extends ProfileDocument & { cap: number; docs: boolean }>(input: {
  snippets: Array<{ title: string; content: string }>;
  documents: T[];
  parts: (ids: string[]) => Promise<Map<string, string[]>>;
  budget?: number;
}): Promise<BusinessProfileSource[]> {
  const sources: BusinessProfileSource[] = [];
  let budget = input.budget ?? PROFILE_SOURCE_TOKENS;
  const links = new Map<string, number>();
  const take = (title: string, parts: string[], cap?: number, url?: string | null) => {
    const taken = profileSource(title, parts, budget, cap);
    if (!taken) return;
    sources.push(taken.source);
    budget -= taken.cost;
    for (const key of new Set(linkedPages(taken.source.text, url ?? null))) links.set(key, (links.get(key) ?? 0) + 1);
  };
  for (const snippet of input.snippets) take(snippet.title, [snippet.content]);
  const loaded = new Map<string, string[]>();
  const partsOf = async (document: T, upcoming: T[]) => {
    if (!loaded.has(document.id)) {
      const ids = [document, ...upcoming.filter((entry) => entry.id !== document.id && !loaded.has(entry.id))].slice(0, PROFILE_DOCUMENT_BATCH).map((entry) => entry.id);
      const fetched = await input.parts(ids);
      for (const id of ids) loaded.set(id, fetched.get(id) ?? []);
    }
    return loaded.get(document.id)!;
  };
  const queue = [...input.documents];
  while (queue.length && budget > 0) {
    let pick = 0;
    if (queue[0]!.docs) {
      // The docs pages that come next in reading order, before the site's other pages.
      let best = links.get(linkKey(queue[0]!.sourceUrl ?? "") ?? "") ?? 0;
      for (let index = 1; index < queue.length && queue[index]!.docs; index++) {
        const count = links.get(linkKey(queue[index]!.sourceUrl ?? "") ?? "") ?? 0;
        if (count > best) { best = count; pick = index; }
      }
    }
    const [document] = queue.splice(pick, 1);
    take(document!.title, await partsOf(document!, queue), document!.cap, document!.sourceUrl);
  }
  return sources;
}

export type BusinessProfileInput = {
  businessName: string;
  locale: string;
  profileSource: ProfileSource;
  /** Identifies the sources, so an unchanged knowledge base isn't written up twice. */
  fingerprint: string;
  currentFingerprint: string | null;
  sources: BusinessProfileSource[];
};

/**
 * The knowledge to write the profile from, by type rather than age: text
 * entries and FAQs by priority, then pages and documents in
 * profileReadingOrder, as selectProfileSources picks them. A text entry goes
 * in whole while it fits the token budget. A page or document goes in up to
 * its own cap, so each one leaves room for the next; one whose first line
 * doesn't fit what's left is skipped.
 */
export async function loadBusinessProfileInput(context: DomainContext, input: { businessId: string }): Promise<BusinessProfileInput | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [business] = await tx.select({ name: businesses.name, defaultLocale: businesses.defaultLocale, summarySource: businesses.summarySource, summaryFingerprint: businesses.summaryFingerprint }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    if (!business) return null;
    const snippets = await tx.select({ title: knowledgeSnippets.title, content: knowledgeSnippets.content }).from(knowledgeSnippets)
      .where(and(eq(knowledgeSnippets.businessId, input.businessId), snippetInScope("knowledge_snippets", input.businessId, BUSINESS_KNOWLEDGE_SCOPE)))
      .orderBy(desc(knowledgeSnippets.priority), asc(knowledgeSnippets.createdAt)).limit(PROFILE_MAX_SNIPPETS);
    const documents = await tx.select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title, sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl }).from(knowledgeDocuments)
      .where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.status, "indexed"), documentInScope("knowledge_documents", input.businessId, BUSINESS_KNOWLEDGE_SCOPE)))
      .orderBy(asc(knowledgeDocuments.createdAt), asc(knowledgeDocuments.id)).limit(PROFILE_MAX_DOCUMENTS);
    const sources = await selectProfileSources({
      snippets,
      documents: profileReadingOrder(documents, business.defaultLocale),
      parts: async (ids) => {
        const chunks = await tx.select({ documentId: knowledgeChunks.documentId, content: knowledgeChunks.content }).from(knowledgeChunks)
          .where(and(eq(knowledgeChunks.businessId, input.businessId), inArray(knowledgeChunks.documentId, ids)))
          .orderBy(asc(knowledgeChunks.sequence));
        return new Map(ids.map((id) => [id, chunks.filter((chunk) => chunk.documentId === id).map((chunk) => chunk.content)]));
      },
    });
    // The prefix and the hash fit the 64-character column.
    const fingerprint = `${PROFILE_FINGERPRINT_PREFIX}${createHash("sha256").update(JSON.stringify([PROFILE_FINGERPRINT_VERSION, business.name, business.defaultLocale, sources])).digest("hex").slice(0, 64 - PROFILE_FINGERPRINT_PREFIX.length)}`;
    return {
      businessName: business.name,
      locale: business.defaultLocale,
      profileSource: business.summarySource,
      fingerprint,
      currentFingerprint: business.summaryFingerprint,
      sources,
    };
  });
}

/**
 * Keeps a summary a person wrote as a shared text entry before the profile
 * replaces it, as migration 0220 did for every business. Only the previous
 * release, while it drains, can still save one.
 */
async function keepOperatorSummaryInTransaction(tx: DatabaseTransaction, businessId: string): Promise<void> {
  const [business] = await tx.select({ summary: businesses.summary, summarySource: businesses.summarySource, defaultLocale: businesses.defaultLocale }).from(businesses).where(eq(businesses.id, businessId)).limit(1).for("update");
  if (business?.summarySource !== "operator" || !business.summary.trim()) return;
  await tx.insert(knowledgeSnippets).values({ businessId, title: businessSummaryEntryTitle(business.defaultLocale), content: business.summary.trim() });
}

/**
 * Puts the placeholder back when a generated profile has no sources left, so
 * GPT-Live stops describing knowledge the business removed.
 */
export async function resetGeneratedBusinessProfile(context: DomainContext, input: { businessId: string; businessName: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const updated = await tx.update(businesses)
      .set({ summary: `${input.businessName.trim()} uses LobbyStack to answer calls.`, summarySource: "placeholder", summaryFingerprint: null, summaryGeneratedAt: null, updatedAt: new Date() })
      .where(and(eq(businesses.id, input.businessId), eq(businesses.summarySource, "generated")))
      .returning({ id: businesses.id });
    if (!updated[0]) return false;
    await enqueueOutbox(tx, {
      topic: "snapshot.refresh",
      businessId: input.businessId,
      aggregateType: "business",
      aggregateId: updated[0].id,
      dedupeKey: `business-summary:${input.businessId}:snapshot:reset:${Date.now()}`,
      payload: { businessId: input.businessId, reason: "summary_reset" },
    });
    return true;
  });
}

/** Saves a generated profile and refreshes the snapshot. A summary a person wrote meanwhile becomes a text entry first. */
export async function saveGeneratedBusinessProfile(context: DomainContext, input: { businessId: string; profile: string; fingerprint: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await keepOperatorSummaryInTransaction(tx, input.businessId);
    const updated = await tx.update(businesses)
      .set({ summary: input.profile, summarySource: "generated", summaryFingerprint: input.fingerprint, summaryGeneratedAt: new Date(), updatedAt: new Date() })
      .where(eq(businesses.id, input.businessId))
      .returning({ id: businesses.id });
    if (!updated[0]) return false;
    await enqueueOutbox(tx, {
      topic: "snapshot.refresh",
      businessId: input.businessId,
      aggregateType: "business",
      aggregateId: updated[0].id,
      dedupeKey: `business-summary:${input.businessId}:snapshot:${input.fingerprint}:${Date.now()}`,
      payload: { businessId: input.businessId, reason: "summary_generated" },
    });
    return true;
  });
}

/** Records a profile the worker saved: how long it is and how many sources it read. */
export async function recordBusinessProfileGenerated(context: DomainContext, input: { businessId: string; profile: string; sourceCount: number }): Promise<void> {
  await recordProductEventBestEffort(context, {
    name: "knowledge.profile_generated",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: { characters: input.profile.length, tokens: countKnowledgeTokens(input.profile), sourceCount: input.sourceCount },
  });
}

export type ProfileRegenerateOutcome = "completed" | "empty" | "failed";

/** Records how a regeneration someone asked for ended, through the API. */
export async function finishBusinessProfileRegenerate(context: DomainContext, input: { businessId: string; outcome: ProfileRegenerateOutcome | null }): Promise<void> {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    // Only a regeneration that was asked for; a retry that succeeds after a failure still reports it.
    await tx.update(businesses).set({ summaryRegenerateStatus: input.outcome }).where(and(eq(businesses.id, input.businessId), isNotNull(businesses.summaryRegenerateStatus)));
  });
}

/** Queues a regeneration someone asked for, which runs even when the knowledge hasn't changed. */
export async function requestBusinessProfileRegenerateInTransaction(tx: DatabaseTransaction, businessId: string): Promise<void> {
  await tx.update(businesses).set({ summaryRegenerateStatus: "pending", updatedAt: new Date() }).where(eq(businesses.id, businessId));
  await enqueueOutbox(tx, {
    topic: "business.generateSummary",
    businessId,
    aggregateType: "business",
    aggregateId: businessId,
    dedupeKey: `business-summary:${businessId}:regenerate:${Date.now()}`,
    payload: { businessId, reason: "operator_regenerate", force: true },
  });
}

/** The profile every agent of the business shares, and how it was written. */
export type BusinessProfile = Pick<typeof businesses.$inferSelect, "summary" | "summarySource" | "summaryRegenerateStatus">;

/** Reads the business's profile. A business that isn't there reads as the sign-up placeholder with no text. */
export async function loadBusinessProfileInTransaction(tx: DatabaseTransaction, businessId: string): Promise<BusinessProfile> {
  const [row] = await tx.select({ summary: businesses.summary, summarySource: businesses.summarySource, summaryRegenerateStatus: businesses.summaryRegenerateStatus }).from(businesses).where(eq(businesses.id, businessId)).limit(1);
  return row ?? { summary: "", summarySource: "placeholder", summaryRegenerateStatus: null };
}

/** Adds the business's profile to an agent's settings, the shape the dashboard and /v1/receptionist show. */
export async function withBusinessProfile<T extends { businessId: string }>(tx: DatabaseTransaction, row: T): Promise<T & BusinessProfile> {
  return { ...row, ...await loadBusinessProfileInTransaction(tx, row.businessId) };
}
