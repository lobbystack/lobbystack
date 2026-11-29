import http from "node:http";
import https from "node:https";
import { gunzipSync } from "node:zlib";

import { assertPublicHttpUrl, createGuardedLookup } from "./urlSafety";

/** A text resource read from a customer's site, with the validators a later conditional read sends back. */
export type PublicResource = { url: string; status: number; contentType: string; body: string; etag?: string; lastModified?: string };

/** Conditional request headers: a 304 answers that the resource hasn't changed. */
export type ConditionalHeaders = { ifNoneMatch?: string | null | undefined; ifModifiedSince?: string | null | undefined };

/** Reads a URL from a customer's site; null when it can't be read. */
export type PublicTextFetcher = (url: string, conditional?: ConditionalHeaders) => Promise<PublicResource | null>;

const MAX_REDIRECTS = 3;

function siteHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./u, "");
}

/**
 * Fetches robots.txt and sitemaps from a customer's site with the same network
 * rules as outbound webhooks: public addresses only, every DNS answer checked
 * and the connection pinned to it, a few redirects on the same site, a short
 * timeout and a size limit. A gzipped sitemap is unpacked.
 */
export function createPublicTextFetcher(options: { maxBytes?: number; timeoutMs?: number; lookup?: ReturnType<typeof createGuardedLookup> } = {}): PublicTextFetcher {
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const lookup = options.lookup ?? createGuardedLookup();
  const once = (url: URL, conditional: ConditionalHeaders | undefined) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (error: Error | null, value?: { status: number; headers: http.IncomingHttpHeaders; body: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const headers: Record<string, string> = { "user-agent": "LobbyStack-Crawler/1.0", accept: "application/xml,text/xml,text/html,text/plain,*/*" };
    // Header values come from a site's own earlier answer; one that could split the request is dropped.
    if (conditional?.ifNoneMatch && !/[\r\n]/u.test(conditional.ifNoneMatch)) headers["if-none-match"] = conditional.ifNoneMatch;
    if (conditional?.ifModifiedSince && !/[\r\n]/u.test(conditional.ifModifiedSince)) headers["if-modified-since"] = conditional.ifModifiedSince;
    const request = client.request(url, { method: "GET", headers, lookup: lookup as never, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let received = 0;
      response.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxBytes) {
          response.destroy();
          finish(new Error("The response is too large."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => finish(null, { status: response.statusCode ?? 502, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", (error) => finish(error));
    });
    const timer = setTimeout(() => {
      request.destroy();
      finish(new Error("The request timed out."));
    }, timeoutMs);
    request.on("error", (error) => finish(error));
    request.end();
  });
  return async (value, conditional) => {
    try {
      let url = await assertPublicHttpUrl(value);
      const host = siteHost(url);
      for (let redirects = 0; ; redirects += 1) {
        const response = await once(url, conditional);
        const location = response.headers.location;
        if (response.status >= 300 && response.status < 400 && location) {
          const next = new URL(location, url);
          if (redirects >= MAX_REDIRECTS || siteHost(next) !== host) return null;
          url = await assertPublicHttpUrl(next.toString());
          continue;
        }
        let body = response.body;
        // A .xml.gz sitemap, or one served gzipped without saying so.
        if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body, { maxOutputLength: maxBytes });
        const header = (name: string) => { const found = response.headers[name]; return typeof found === "string" && found.length <= 512 ? found : undefined; };
        const etag = header("etag");
        const lastModified = header("last-modified");
        return { url: url.toString(), status: response.status, contentType: String(response.headers["content-type"] ?? ""), body: body.toString("utf8"), ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
      }
    } catch {
      return null;
    }
  };
}
