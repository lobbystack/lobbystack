import { primaryLanguage } from "@lobbystack/shared";

import type { PublicTextFetcher } from "./publicFetch";

/** A page a sitemap lists, with the language its own hreflang alternate gives it. */
export type SitemapPage = { url: string; language: string | null };

type ParsedSitemap = { sitemaps: string[]; pages: Array<{ url: string; alternates: Array<{ language: string; url: string }> }> };

// A big site's sitemaps stay readable without letting one site keep the worker busy.
const MAX_SITEMAPS = 50;
const MAX_PAGES = 50_000;

function decodeXml(value: string): string {
  return value
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/u, "$1")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&apos;/gu, "'").replace(/&amp;/gu, "&")
    .trim();
}

function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(attributes);
  return match ? decodeXml(match[1] ?? match[2] ?? "") : null;
}

function loc(block: string): string | null {
  const match = /<(?:[\w-]+:)?loc\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?loc>/iu.exec(block);
  return match?.[1] ? decodeXml(match[1]) : null;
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
    for (const line of body.split(/\r?\n/u)) if (/^https?:\/\//iu.test(line.trim())) result.pages.push({ url: line.trim(), alternates: [] });
    return result;
  }
  for (const match of body.matchAll(/<(?:[\w-]+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?sitemap>/giu)) {
    const url = loc(match[1] ?? "");
    if (url) result.sitemaps.push(url);
  }
  for (const match of body.matchAll(/<(?:[\w-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?url>/giu)) {
    const block = match[1] ?? "";
    const url = loc(block);
    if (!url) continue;
    const alternates: Array<{ language: string; url: string }> = [];
    for (const link of block.matchAll(/<(?:[\w-]+:)?link\b([^>]*)\/?>/giu)) {
      const attributes = link[1] ?? "";
      const language = attribute(attributes, "hreflang");
      const href = attribute(attributes, "href");
      if (attribute(attributes, "rel")?.toLowerCase() === "alternate" && language && href) alternates.push({ language, url: href });
    }
    result.pages.push({ url, alternates });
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
      for (const page of parsed.pages) {
        if (pages.size >= MAX_PAGES) break;
        if (!onSite(root, page.url) || pages.has(page.url)) continue;
        const own = page.alternates.find((alternate) => alternate.language.toLowerCase() !== "x-default" && sameUrl(alternate.url, page.url));
        pages.set(page.url, { url: page.url, language: primaryLanguage(own?.language) });
      }
    }
    // A sitemap the robots.txt names is the site's word; /sitemap.xml is only the fallback.
    if (pages.size) break;
  }
  return [...pages.values()];
}
