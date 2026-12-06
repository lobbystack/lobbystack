import { posthogSources, recordingStorageSource } from "./csp";
import { MARKETING_CHAT_WIDGET_ORIGIN } from "./src/marketing/lib/chat-widget";

/**
 * Single source of truth for the security headers the admin app sends.
 *
 * Both the proxy and next.config.ts emit these values, so their ownership lives here.
 * Embeddable routes intentionally differ: they must stay frameable across origins, and
 * the server config must not re-add the global X-Frame-Options: DENY on top of them.
 */

export function securityHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const recordingOrigin = recordingStorageSource(env);
  const posthogOrigin = posthogSources(env).join(" ");
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      `script-src 'self' 'unsafe-inline'${env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""} https://challenges.cloudflare.com ${posthogOrigin}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      `connect-src 'self' ${posthogOrigin} https://challenges.cloudflare.com${recordingOrigin ? ` ${recordingOrigin}` : ""} wss:`,
      "font-src 'self' data:",
      "frame-src 'self' https://challenges.cloudflare.com",
      "form-action 'self'",
      `media-src 'self' blob:${recordingOrigin ? ` ${recordingOrigin}` : ""}`,
      "worker-src 'self' blob:",
    ].join("; "),
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-DNS-Prefetch-Control": "off",
    "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
  };
}

function originOf(value: string | undefined): string | undefined {
  try {
    return value ? new URL(value).origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The marketing site's policy. Its hero voice demo calls the dashboard host's
 * live-call API, its navbar asks the dashboard whether the visitor is signed
 * in, Cloudflare Web Analytics loads its beacon from its own origin, its
 * search page runs Pagefind's WebAssembly, and the dashboard host serves the
 * chat widget's loader and the chat it frames, which may use the microphone.
 */
export function marketingSecurityHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const posthogOrigin = posthogSources(env).join(" ");
  const callOrigins = Array.from(new Set(
    [originOf(env.APP_BASE_URL) ?? "https://app.lobbystack.com", originOf(env.NEXT_PUBLIC_APP_URL), originOf(env.NEXT_PUBLIC_LIVE_CALL_ENDPOINT), MARKETING_CHAT_WIDGET_ORIGIN].filter(Boolean),
  )).join(" ");
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      // Pagefind compiles its search engine from WebAssembly on /search/.
      `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""} https://static.cloudflareinsights.com ${MARKETING_CHAT_WIDGET_ORIGIN} ${posthogOrigin}`,
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' data: ${posthogOrigin}`,
      `connect-src 'self' ${callOrigins} https://cloudflareinsights.com ${posthogOrigin}`,
      "font-src 'self' data:",
      `frame-src 'self' ${MARKETING_CHAT_WIDGET_ORIGIN}`,
      "form-action 'self'",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
    ].join("; "),
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": `camera=(), microphone=(self "${MARKETING_CHAT_WIDGET_ORIGIN}"), geolocation=()`,
  };
}

/** The same policy set, but frameable across origins and without the DENY framing header. */
export function embeddableSecurityHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const base = securityHeaders(env);
  const { "X-Frame-Options": _deny, ...rest } = base;
  const csp = base["Content-Security-Policy"] ?? "";
  return {
    ...rest,
    "Content-Security-Policy": csp.replace("frame-ancestors 'none'", "frame-ancestors *"),
  };
}

/**
 * The logo onboarding saved may be an SVG, and an SVG opened on its own is a
 * document. Serve it with no script, no requests and a sandbox, whichever of
 * the proxy, next.config.ts or the route sets the header last.
 */
export const BRAND_LOGO_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "X-Content-Type-Options": "nosniff",
};

export function brandLogoSecurityHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return { ...securityHeaders(env), ...BRAND_LOGO_SECURITY_HEADERS };
}

/** Header records converted to the shape the next.config.ts headers array expects. */
export function toNextHeaderList(headers: Record<string, string>): Array<{ key: string; value: string }> {
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

/** Iframe document routes that must stay embeddable across origins. */
export const EMBED_PATH_PREFIXES = ["/embed.js", "/embed/"] as const;

export function isEmbeddablePath(pathname: string): boolean {
  return EMBED_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

