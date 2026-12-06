import { primaryLanguage, websitePageKind, websitePageKindOrder, websitePathLanguage, withoutTrailingSlashes } from "@lobbystack/shared";

/** A page a crawl could read, with the language its sitemap or `<html lang>` gives it, and its sitemap `<lastmod>`. */
export type CandidatePage = { url: string; language?: string | null | undefined; lastModified?: string | null | undefined };

// Files that aren't web pages. A PDF would cost a credit per page of it.
const NOT_A_PAGE = /\.(?:pdf|jpe?g|png|gif|webp|avif|svg|ico|mp[34]|mov|webm|zip|gz|xml|json|css|js|txt|docx?|xlsx?|pptx?)$/iu;

// Pages a caller never asks about: sign-in, search, cart and account pages, and the legal fine print.
const SKIPPED_SEGMENTS = new Set(["login", "log-in", "signin", "sign-in", "signup", "sign-up", "register", "logout", "search", "cart", "basket", "checkout", "account", "my-account", "wp-admin", "wp-login.php", "privacy", "privacy-policy", "terms", "terms-of-service", "terms-and-conditions", "tos", "cookies", "cookie-policy"]);

function skipped(url: string): boolean {
  return pathOf(url).toLowerCase().split("/").some((segment) => SKIPPED_SEGMENTS.has(segment));
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function isHome(url: string): boolean {
  return pathOf(url).replace(/\/+$/u, "") === "";
}

/** A page's own language, then the one its locale path prefix names. */
function declaredLanguage(page: CandidatePage): string | null {
  return primaryLanguage(page.language) ?? websitePathLanguage(page.url);
}

/**
 * The language of the site's pages that don't say theirs: the home page's,
 * or else what most pages without a locale prefix declare. Null when nothing
 * tells.
 */
function siteDefaultLanguage(pages: CandidatePage[]): string | null {
  const home = pages.find((page) => isHome(page.url) && declaredLanguage(page));
  if (home) return declaredLanguage(home);
  const votes = new Map<string, number>();
  for (const page of pages) {
    const language = primaryLanguage(page.language);
    if (language && !websitePathLanguage(page.url)) votes.set(language, (votes.get(language) ?? 0) + 1);
  }
  return [...votes.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;
}

/**
 * The pages in one language: the business's when locale names it, the site's
 * own otherwise. A page that doesn't declare a language takes the site's.
 * When no page matches, all of them stay.
 */
export function pagesInLanguage<T extends CandidatePage>(pages: T[], locale?: string | null): T[] {
  const fallback = siteDefaultLanguage(pages);
  const languageOf = (page: CandidatePage) => declaredLanguage(page) ?? fallback;
  const target = primaryLanguage(locale) ?? fallback;
  const anyMatch = target !== null && pages.some((page) => languageOf(page) === target);
  // With nothing declared in the target language, undeclared pages are taken to be in it.
  const kept = pages.filter((page) => {
    const language = languageOf(page);
    return language === null ? !anyMatch : language === target;
  });
  return kept.length ? kept : pages;
}

/**
 * Orders pages by kind (pricing, then products, then home, about and contact,
 * then docs and help, then the rest, then blog posts, then API reference and
 * changelogs), shallower paths first within a kind.
 */
export function rankPages<T extends CandidatePage>(pages: T[]): T[] {
  return pages
    .map((page, index) => ({ page, index, kind: websitePageKindOrder(websitePageKind(page.url)), depth: pathOf(page.url).split("/").filter(Boolean).length }))
    .sort((left, right) => left.kind - right.kind || left.depth - right.depth || left.index - right.index)
    .map(({ page }) => page);
}

/** A page URL without its fragment, as URL writes it. Null when it isn't a URL. */
export function normalizedPageUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * The URLs a crawl reads, in order: web pages only, each once, without
 * sign-in, cart, account or legal pages, in the business's language, ranked
 * by kind, up to the limit. API reference and changelog pages are left out
 * when the site has other pages, and read when it has nothing else.
 */
export function selectWebsitePages(pages: CandidatePage[], input: { locale?: string | null | undefined; limit: number }): string[] {
  return selectWebsiteCandidates(pages, input).map((page) => page.url);
}

/** The pages selectWebsitePages picks, each with what its sitemap said about it. */
export function selectWebsiteCandidates<T extends CandidatePage>(pages: T[], input: { locale?: string | null | undefined; limit: number }): T[] {
  const unique = new Map<string, T>();
  for (const page of pages) {
    const url = normalizedPageUrl(page.url);
    if (url && !NOT_A_PAGE.test(pathOf(url)) && !skipped(url) && !unique.has(url)) unique.set(url, { ...page, url });
  }
  const ranked = rankPages(pagesInLanguage([...unique.values()], input.locale));
  // A docs site's generated API reference can outnumber its other pages many times over, and callers never ask about it.
  const others = ranked.filter((page) => websitePageKind(page.url) !== "reference");
  return (others.length ? others : ranked).slice(0, Math.max(0, input.limit));
}

/**
 * One key for a page URL however a crawl or a stored page writes it: host
 * without www, path without a trailing slash, and the query. Null when it
 * isn't a URL.
 */
export function pageExclusionKey(value: string): string | null {
  try {
    const parsed = new URL(value);
    return `${parsed.host.toLowerCase().replace(/^www\./u, "")}${withoutTrailingSlashes(parsed.pathname)}${parsed.search}`;
  } catch {
    return null;
  }
}
