import { parseWebsiteAddress, trimTrailingSlashes, websiteHostProblem } from "@lobbystack/shared";

// The operator can fix these, so the API answers 422 with the message instead of a server error.
function invalidWebsiteUrl(message: string): Error {
  return Object.assign(new Error(message), { status: 422, code: "website_url_invalid" });
}

/** `keepQuery` is for crawled pages: on sites with links like `/?page_id=2`, the query is what tells pages apart. */
export function normalizeWebsiteSourceUrl(value: string, options: { keepQuery?: boolean } = {}): string {
  const url = parseWebsiteAddress(value);
  if (!url) throw invalidWebsiteUrl("Enter a valid website URL.");
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidWebsiteUrl("Website URL must use HTTP or HTTPS.");
  if (url.username || url.password) throw invalidWebsiteUrl("Website URL must not include credentials.");
  const hostProblem = websiteHostProblem(url.hostname);
  if (hostProblem === "no_domain") throw invalidWebsiteUrl("Website URL must include a domain, such as example.com.");
  if (hostProblem) throw invalidWebsiteUrl("Website URL must use a public hostname.");
  const path = url.pathname === "/" ? "/" : trimTrailingSlashes(url.pathname);
  if (!options.keepQuery) return `${url.origin}${path}`;
  // Tracking and comment-reply links show the same page, so they must not become separate documents.
  for (const key of [...url.searchParams.keys()]) if (/^(utm_.*|gclid|fbclid|msclkid|replytocom)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return `${url.origin}${path}${url.search}`;
}
