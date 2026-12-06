/** The reason a website import or demo keeps when its address has no website: the host doesn't exist. */
export const WEBSITE_NOT_FOUND_ERROR = "We couldn't find this website. Check the address.";

/**
 * A website address as the API reads it: https unless it names a scheme,
 * where a colon before a digit starts a port, as in example.com:8080. Null
 * when it isn't a URL.
 */
export function parseWebsiteAddress(value: string): URL | null {
  const trimmed = value.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
}

// Names that only reach machines on a local network.
const LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".localdomain", ".home.arpa"];

/** Why a hostname can't be a public website. */
export type WebsiteHostProblem = "local" | "ip" | "no_domain";

/**
 * Why a hostname, as `URL.hostname` gives it, can't be a public website:
 * `local` for localhost and other local-network names, `ip` for an IP
 * address, `no_domain` for a name without a dot such as `nosuchhost`. Null
 * when it can be one. It reads the name once, without a regex, since
 * customers type it.
 */
export function websiteHostProblem(hostname: string): WebsiteHostProblem | null {
  const lower = hostname.toLowerCase();
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (host === "localhost" || LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "local";
  // URL keeps an IPv6 address in brackets and writes an IPv4 one as four numbers.
  if (host.startsWith("[")) return "ip";
  let labels = 1;
  let labelLength = 0;
  let numeric = true;
  for (const char of host) {
    if (char === ".") {
      if (labelLength === 0) return "no_domain";
      labels += 1;
      labelLength = 0;
      continue;
    }
    labelLength += 1;
    if (char < "0" || char > "9") numeric = false;
  }
  if (host && numeric) return "ip";
  return labels < 2 || labelLength === 0 ? "no_domain" : null;
}

/** Whether an address can be a public website: http or https, no credentials, and a host websiteHostProblem accepts. */
export function isPublicWebsiteAddress(value: string): boolean {
  const url = parseWebsiteAddress(value);
  return url !== null && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && websiteHostProblem(url.hostname) === null;
}

/**
 * What kind of page a website URL is, read from its path. Crawls read pages
 * in this order and search ranks them by it, so a business's pricing page
 * comes before its blog.
 */
export const websitePageKinds = ["pricing", "product", "general", "docs", "other", "blog", "reference"] as const;
export type WebsitePageKind = (typeof websitePageKinds)[number];

// Path segments in English plus the interface languages, lowercased and without accents.
const SEGMENT_KINDS: Record<Exclude<WebsitePageKind, "other" | "reference">, ReadonlySet<string>> = {
  pricing: new Set([
    "pricing", "price", "prices", "rates",
    "tarifs", "tarif", "prix", "forfaits",
    "precios", "precio",
    "cene", "cena", "cenovnik",
  ]),
  product: new Set([
    "product", "products", "features", "feature", "services", "service", "solutions", "solution", "offers", "offer", "packages", "menu",
    "produits", "produit", "fonctionnalites",
    "productos", "producto", "funciones", "caracteristicas", "servicios", "servicio", "soluciones",
    "paketi", "proizvodi", "proizvod", "funkcije", "usluge", "usluga", "resenja",
  ]),
  general: new Set([
    "about", "about-us", "aboutus", "company", "contact", "contact-us", "contactus", "faq", "faqs", "hours", "location", "locations", "team",
    "a-propos", "apropos", "qui-sommes-nous", "nous-joindre", "equipe",
    "acerca", "acerca-de", "sobre-nosotros", "nosotros", "contacto", "preguntas-frecuentes", "equipo",
    "o-nama", "kontakt", "pitanja", "tim",
  ]),
  docs: new Set(["docs", "doc", "documentation", "help", "support", "guides", "guide", "kb", "knowledge-base", "manual", "aide", "ayuda", "soporte", "pomoc", "podrska", "uputstva"]),
  blog: new Set([
    "blog", "blogs", "news", "articles", "article", "posts", "post", "press", "stories", "updates", "events",
    "actualites", "nouvelles", "noticias", "articulos", "novedades", "vesti", "novosti", "clanci",
  ]),
};

// API reference and changelogs: generated pages a caller never asks about,
// which can outnumber a docs site's other pages. Any segment counts, so a
// reference under /docs is one too.
const REFERENCE_SEGMENTS: ReadonlySet<string> = new Set(["api-reference", "apireference", "api-docs", "api-ref", "reference", "openapi", "swagger", "swagger-ui", "redoc", "changelog", "changelogs", "change-log", "release-notes", "releasenotes", "releases"]);

const languageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

/** The language a path segment like `fr` or `pt-BR` names, lowercased primary subtag, or null. */
export function languageFromPathSegment(segment: string): string | null {
  if (!/^[a-z]{2}(?:[-_][a-z]{2,4})?$/iu.test(segment)) return null;
  const tag = segment.replace("_", "-");
  try {
    return languageNames.of(tag) ? tag.slice(0, 2).toLowerCase() : null;
  } catch {
    return null;
  }
}

function pathSegments(url: string): string[] {
  try {
    return new URL(url).pathname.split("/").filter(Boolean).map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  } catch {
    return [];
  }
}

/** The language a URL's first path segment names, as in `/fr/pricing`, or null. */
export function websitePathLanguage(url: string): string | null {
  const [first] = pathSegments(url);
  return first ? languageFromPathSegment(first) : null;
}

/** A URL's path segments after any locale prefix. */
function contentSegments(url: string): string[] {
  const segments = pathSegments(url);
  return segments[0] && languageFromPathSegment(segments[0]) ? segments.slice(1) : segments;
}

function normalizeSegment(segment: string): string {
  return segment.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\.(?:html?|php|aspx?)$/u, "");
}

/** A URL's path segments after any locale prefix, lowercased and without accents or a file extension. */
export function websitePageSegments(url: string): string[] {
  return contentSegments(url).map(normalizeSegment);
}

/** Whether any path segment of a URL names a blog, news or press section. */
export function isWebsiteBlogPage(url: string): boolean {
  return websitePageSegments(url).some((segment) => SEGMENT_KINDS.blog.has(segment));
}

/** Whether a URL points to an API reference, OpenAPI or Swagger page, or a changelog. */
export function isWebsiteReferencePage(url: string): boolean {
  return websitePageKind(url) === "reference";
}

// Words that name a pricing page only as a path's last segment, as in
// /plans. With a page under them, as in /plans/the-aspen, they're more often
// floor plans or treatment plans.
const PLAN_SEGMENTS: ReadonlySet<string> = new Set(["plans", "plan", "planes"]);

/** Every path segment that can make a pricing page, lowercased and without accents. */
export const websitePricingSegments: readonly string[] = [...SEGMENT_KINDS.pricing, ...PLAN_SEGMENTS];

function segmentKind(segment: string, last: boolean): Exclude<WebsitePageKind, "other" | "reference"> | null {
  if (PLAN_SEGMENTS.has(segment)) return last ? "pricing" : null;
  for (const kind of ["blog", "docs", "pricing", "product", "general"] as const) {
    if (SEGMENT_KINDS[kind].has(segment)) return kind;
  }
  return null;
}

/**
 * The kind of page a URL points to: reference when any path segment names
 * one, else from its first path segment that names a kind. A pricing segment
 * under a product or general one still makes a pricing page, as in
 * /solutions/clinics/pricing. The home page is general.
 */
export function websitePageKind(url: string): WebsitePageKind {
  const segments = websitePageSegments(url);
  if (segments.some((segment) => REFERENCE_SEGMENTS.has(segment) || /^(?:openapi|swagger)\b/u.test(segment))) return "reference";
  if (segments.length === 0 || (segments.length === 1 && /^(?:index|home|accueil|inicio|pocetna)$/u.test(segments[0]!))) return "general";
  let section: "product" | "general" | null = null;
  for (const [index, segment] of segments.entries()) {
    const kind = segmentKind(segment, index === segments.length - 1);
    if (!kind) continue;
    if (kind === "product" || kind === "general") section ??= kind;
    else if (section === null || kind === "pricing") return kind;
  }
  return section ?? "other";
}

/** Where a page kind sorts: 0 first. */
export function websitePageKindOrder(kind: WebsitePageKind): number {
  return websitePageKinds.indexOf(kind);
}

/**
 * One key for every language copy of a page: its host without www and its
 * path without a locale prefix or trailing slash. `/fr/pricing` and `/pricing`
 * share a key.
 */
export function websitePageKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.host.toLowerCase().replace(/^www\./u, "")}/${contentSegments(url).join("/").toLowerCase()}`;
  } catch {
    return null;
  }
}

/** A path without its trailing slashes, in one pass: `/a/b//` becomes `/a/b`. */
export function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

/** The primary subtag of a language tag, lowercased: `en-US` becomes `en`. */
export function primaryLanguage(tag: string | null | undefined): string | null {
  const primary = tag?.trim().split(/[-_]/u)[0]?.toLowerCase();
  return primary && /^[a-z]{2,3}$/u.test(primary) ? primary : null;
}
