import { createHash } from "node:crypto";

import type { PublicTextFetcher } from "./publicFetch";

// Elements whose text isn't the page's content: code, styles, and the navigation and footers every page repeats.
const SKIPPED_ELEMENTS = new Set(["script", "style", "noscript", "template", "svg", "iframe", "nav", "header", "footer", "head"]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/** HTML's text without tags, comments or the skipped elements, in one forward pass. */
function visibleText(html: string): string {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let position = 0;
  while (position < html.length) {
    const open = html.indexOf("<", position);
    if (open < 0) {
      parts.push(html.slice(position));
      break;
    }
    parts.push(html.slice(position, open), " ");
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      position = end + 3;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close < 0) break;
    let nameEnd = open + 1;
    while (nameEnd < close && /[a-z0-9-]/iu.test(html[nameEnd]!)) nameEnd += 1;
    const name = lower.slice(open + 1, nameEnd);
    position = close + 1;
    if (SKIPPED_ELEMENTS.has(name) && html[close - 1] !== "/") {
      // Skips to the element's end tag; a page that never closes it has no more text worth reading.
      const end = lower.indexOf(`</${name}`, position);
      if (end < 0) break;
      const after = html.indexOf(">", end);
      if (after < 0) break;
      position = after + 1;
    }
  }
  return parts.join("");
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/giu, (entity, code: string) => {
    const lower = code.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Math.min(parseInt(lower.slice(2), 16), 0x10ffff));
    if (lower.startsWith("#")) return String.fromCodePoint(Math.min(Number(lower.slice(1)), 0x10ffff));
    return ENTITIES[lower] ?? entity;
  });
}

/**
 * A page's visible text, normalized so that what changes on every request
 * doesn't count: whitespace collapsed, and times, dates, long numbers and
 * token-like strings such as nonces dropped.
 */
export function normalizedPageText(html: string): string {
  return decodeEntities(visibleText(html))
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?\b/giu, " ")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?\b/giu, " ")
    .replace(/[a-z0-9_]{32,}/giu, " ")
    .replace(/\b[0-9a-f]{16,}\b/giu, " ")
    .replace(/\d{6,}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** A fingerprint of a page's normalized visible text, and how long that text is. */
export function pageTextFingerprint(html: string): { fingerprint: string; length: number } {
  const text = normalizedPageText(html);
  return { fingerprint: createHash("sha256").update(text).digest("hex"), length: text.length };
}

/** What a website read last saw of a page. */
export type StoredPageSignals = { etag?: string | null; lastModified?: string | null };

/**
 * What a cheap read of a page says: `not_modified` when the site answered
 * 304 to the validators, `gone` when it answered 404 or 410, `page` with the
 * page's validators and text fingerprint, or `unreadable` when the read
 * failed or wasn't HTML.
 */
export type PageCheck =
  | { kind: "not_modified" }
  | { kind: "gone" }
  | { kind: "page"; etag: string | null; lastModified: string | null; fingerprint: string; textLength: number }
  | { kind: "unreadable" };

/** Reads a page the way the refresh checks it, sending back its stored validators. Costs no crawling credits. */
export async function checkWebsitePage(fetchText: PublicTextFetcher, url: string, stored: StoredPageSignals = {}): Promise<PageCheck> {
  const response = await fetchText(url, { ifNoneMatch: stored.etag, ifModifiedSince: stored.lastModified });
  if (!response) return { kind: "unreadable" };
  if (response.status === 304) return { kind: "not_modified" };
  if (response.status === 404 || response.status === 410) return { kind: "gone" };
  if (response.status >= 300 || !/html/iu.test(response.contentType)) return { kind: "unreadable" };
  const { fingerprint, length } = pageTextFingerprint(response.body);
  return { kind: "page", etag: response.etag ?? null, lastModified: response.lastModified ?? null, fingerprint, textLength: length };
}
