import { primaryLanguage } from "@lobbystack/shared";

import type { PublicTextFetcher } from "./publicFetch";

/**
 * A page a sitemap lists, with the language its own hreflang alternate gives
 * it and its `<lastmod>`, as an ISO time, when the sitemap's dates can be
 * trusted.
 */
export type SitemapPage = { url: string; language: string | null; lastModified: string | null };

type ParsedSitemap = { sitemaps: string[]; pages: Array<{ url: string; alternates: Array<{ language: string; url: string }>; lastModified: string | null }> };

// A sitemap whose dates are all within this of the time it was read writes the read time, not the pages' changes.
const GENERATED_LASTMOD_MS = 60 * 60_000;

/** A `<lastmod>` as an ISO time, or null when it isn't a date. */
function lastModifiedOf(block: string): string | null {
  const [value] = elements(block, "lastmod", 1);
  if (!value) return null;
  const time = Date.parse(decodeXml(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * Drops a sitemap's `<lastmod>` dates when they don't describe the pages:
 * every entry shares one date, or every date is about the time the sitemap
 * was read, as a sitemap built on each request writes.
 */
export function trustedLastModified<T extends { lastModified: string | null }>(pages: T[], now: number = Date.now()): T[] {
  const dated = pages.flatMap((page) => (page.lastModified ? [Date.parse(page.lastModified)] : []));
  const oneValue = dated.length > 1 && dated.every((time) => time === dated[0]);
  const readTime = dated.length > 0 && dated.every((time) => Math.abs(now - time) <= GENERATED_LASTMOD_MS);
  return oneValue || readTime ? pages.map((page) => ({ ...page, lastModified: null })) : pages;
}

// A big site's sitemaps stay readable without letting one site keep the worker busy.
const MAX_SITEMAPS = 50;
const MAX_PAGES = 50_000;

// The sitemap protocol allows 50,000 entries a file; reading stops there.
const MAX_ENTRIES_PER_FILE = 50_000;
const MAX_ALTERNATES_PER_PAGE = 100;

function decodeXml(value: string): string {
  const trimmed = value.trim();
  const text = trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>") ? trimmed.slice(9, -3) : trimmed;
  return text
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&apos;/gu, "'").replace(/&amp;/gu, "&")
    .trim();
}

function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(attributes);
  return match ? decodeXml(match[1] ?? match[2] ?? "") : null;
}

type Tag = { name: string; closing: boolean; attributes: string; start: number; end: number };

const isNameCharacter = (code: number) => (code >= 48 && code <= 58) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46 || code === 95;

/**
 * The tags in an XML text, in order, with their names lowercased and without
 * a namespace prefix. One pass that only moves forward, so its time stays
 * linear on any body, such as thousands of tags that never close. Comments
 * and CDATA sections are skipped.
 */
function* tags(text: string): Generator<Tag> {
  let position = 0;
  // The next ">" at or after position, found once and reused, so a run of unfinished tags isn't rescanned.
  let nextClose = -2;
  while (position < text.length) {
    const start = text.indexOf("<", position);
    if (start < 0) return;
    if (text.startsWith("<!--", start) || text.startsWith("<![CDATA[", start)) {
      const terminator = text.startsWith("<!--", start) ? "-->" : "]]>";
      const finish = text.indexOf(terminator, start);
      if (finish < 0) return;
      position = finish + terminator.length;
      continue;
    }
    const closing = text.charCodeAt(start + 1) === 47;
    let nameEnd = start + (closing ? 2 : 1);
    while (nameEnd < text.length && isNameCharacter(text.charCodeAt(nameEnd))) nameEnd += 1;
    const qualified = text.slice(start + (closing ? 2 : 1), nameEnd);
    if (nextClose !== -1 && nextClose < nameEnd) nextClose = text.indexOf(">", nameEnd);
    if (nextClose < 0) return;
    if (qualified) {
      const name = qualified.slice(qualified.lastIndexOf(":") + 1).toLowerCase();
      yield { name, closing, attributes: text.slice(nameEnd, nextClose), start, end: nextClose + 1 };
    }
    position = nextClose + 1;
  }
}

/** The contents of each element with this name, such as each url of a urlset, up to a limit. */
function elements(text: string, name: string, limit: number): string[] {
  const found: string[] = [];
  let contentStart = -1;
  for (const tag of tags(text)) {
    if (tag.name !== name) continue;
    if (!tag.closing && contentStart < 0 && !tag.attributes.trimEnd().endsWith("/")) contentStart = tag.end;
    else if (tag.closing && contentStart >= 0) {
      found.push(text.slice(contentStart, tag.start));
      contentStart = -1;
      if (found.length >= limit) break;
    }
  }
  return found;
}

function loc(block: string): string | null {
  const [value] = elements(block, "loc", 1);
  return value ? decodeXml(value) : null;
}

/** The sitemaps a robots.txt names in its `Sitemap:` lines. */
export function sitemapsFromRobots(text: string, base: URL): string[] {
  const sitemaps: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*sitemap\s*:\s*(\S+)/iu.exec(line);
    if (!match?.[1]) continue;
    try {
      sitemaps.push(new URL(match[1], base).toString());
    } catch {
      // Not a URL: skip the line.
    }
  }
  return sitemaps;
}

/**
 * Reads a sitemap or a sitemap index: the sitemaps an index lists, and the
 * pages a sitemap lists with their `xhtml:link` hreflang alternates. A plain
 * text sitemap lists one URL per line.
 */
export function parseSitemap(body: string): ParsedSitemap {
  const result: ParsedSitemap = { sitemaps: [], pages: [] };
  if (!body.includes("<")) {
    for (const line of body.split(/\r?\n/u)) if (/^https?:\/\//iu.test(line.trim())) result.pages.push({ url: line.trim(), alternates: [], lastModified: null });
    return result;
  }
  for (const block of elements(body, "sitemap", MAX_ENTRIES_PER_FILE)) {
    const url = loc(block);
    if (url) result.sitemaps.push(url);
  }
  for (const block of elements(body, "url", MAX_ENTRIES_PER_FILE)) {
    const url = loc(block);
    if (!url) continue;
    const alternates: Array<{ language: string; url: string }> = [];
    for (const link of tags(block)) {
      if (link.name !== "link" || link.closing) continue;
      const language = attribute(link.attributes, "hreflang");
      const href = attribute(link.attributes, "href");
      if (attribute(link.attributes, "rel")?.toLowerCase() === "alternate" && language && href) alternates.push({ language, url: href });
      if (alternates.length >= MAX_ALTERNATES_PER_PAGE) break;
    }
    result.pages.push({ url, alternates, lastModified: lastModifiedOf(block) });
  }
  return result;
}

function sameUrl(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.host.toLowerCase().replace(/^www\./u, "") === b.host.toLowerCase().replace(/^www\./u, "") && a.pathname.replace(/\/+$/u, "") === b.pathname.replace(/\/+$/u, "") && a.search === b.search;
  } catch {
    return false;
  }
}

/** True when a URL is on the same site as the root, ignoring www, and under the root's path. */
export function onSite(root: URL, value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.hostname.toLowerCase().replace(/^www\./u, "") !== root.hostname.toLowerCase().replace(/^www\./u, "")) return false;
    const base = root.pathname.replace(/\/+$/u, "");
    return !base || url.pathname === base || url.pathname.startsWith(`${base}/`);
  } catch {
    return false;
  }
}

/**
 * The pages a site's sitemaps list, read from the `Sitemap:` lines of its
 * robots.txt, then from /sitemap.xml, following sitemap indexes. Only pages
 * on the root's site and under its path count. Empty when the site has no
 * sitemap the fetcher can read.
 */
export async function discoverSitemapPages(root: URL, fetchText: PublicTextFetcher): Promise<SitemapPage[]> {
  const robots = await fetchText(new URL("/robots.txt", root).toString());
  const fromRobots = robots && robots.status < 300 ? sitemapsFromRobots(robots.body, root).filter((url) => onSite(new URL(root.origin), url)) : [];
  const pages = new Map<string, SitemapPage>();
  for (const start of [fromRobots, [new URL("/sitemap.xml", root).toString()]]) {
    if (!start.length) continue;
    const queue = [...start];
    const seen = new Set<string>();
    while (queue.length && seen.size < MAX_SITEMAPS && pages.size < MAX_PAGES) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const response = await fetchText(next);
      if (!response || response.status >= 300) continue;
      const parsed = parseSitemap(response.body);
      for (const sitemap of parsed.sitemaps) if (onSite(new URL(root.origin), sitemap)) queue.push(sitemap);
      for (const page of trustedLastModified(parsed.pages)) {
        if (pages.size >= MAX_PAGES) break;
        if (!onSite(root, page.url) || pages.has(page.url)) continue;
        const own = page.alternates.find((alternate) => alternate.language.toLowerCase() !== "x-default" && sameUrl(alternate.url, page.url));
        pages.set(page.url, { url: page.url, language: primaryLanguage(own?.language), lastModified: page.lastModified });
      }
    }
    // A sitemap the robots.txt names is the site's word; /sitemap.xml is only the fallback.
    if (pages.size) break;
  }
  return [...pages.values()];
}
