/** The reason a website import or demo keeps when its address has no website: the host doesn't exist. */
export const WEBSITE_NOT_FOUND_ERROR = "We couldn't find this website. Check the address.";

/**
 * What kind of page a website URL is, read from its path. Crawls read pages
 * in this order and search ranks them by it, so a business's pricing page
 * comes before its blog.
 */
export const websitePageKinds = ["product", "general", "docs", "other", "blog", "reference"] as const;
export type WebsitePageKind = (typeof websitePageKinds)[number];

// Path segments in English plus the interface languages, lowercased and without accents.
const SEGMENT_KINDS: Record<Exclude<WebsitePageKind, "other" | "reference">, ReadonlySet<string>> = {
  product: new Set([
    "pricing", "price", "prices", "plans", "plan", "product", "products", "features", "feature", "services", "service", "solutions", "solution", "offers", "offer", "packages", "rates", "menu",
    "tarifs", "tarif", "prix", "forfaits", "produits", "produit", "fonctionnalites", "solutions",
    "precios", "precio", "planes", "productos", "producto", "funciones", "caracteristicas", "servicios", "servicio", "soluciones",
    "cene", "cena", "cenovnik", "paketi", "proizvodi", "proizvod", "funkcije", "usluge", "usluga", "resenja",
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

/** The kind of page a URL points to: reference when any path segment names one, else from its first path segment that names a kind. The home page is general. */
export function websitePageKind(url: string): WebsitePageKind {
  const segments = websitePageSegments(url);
  if (segments.some((segment) => REFERENCE_SEGMENTS.has(segment) || /^(?:openapi|swagger)\b/u.test(segment))) return "reference";
  if (segments.length === 0 || (segments.length === 1 && /^(?:index|home|accueil|inicio|pocetna)$/u.test(segments[0]!))) return "general";
  for (const segment of segments) {
    for (const kind of ["blog", "docs", "product", "general"] as const) {
      if (SEGMENT_KINDS[kind].has(segment)) return kind;
    }
  }
  return "other";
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
