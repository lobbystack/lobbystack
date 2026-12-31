import { createHmac, timingSafeEqual } from "node:crypto";

/** Restore the configured public endpoint while retaining the exact signed query. */
export function resolveTwilioWebhookUrl(requestUrl: string, publicEndpoint?: string): string {
  if (!publicEndpoint) return requestUrl;
  const endpoint = new URL(publicEndpoint);
  endpoint.search = new URL(requestUrl).search;
  endpoint.hash = "";
  return endpoint.toString();
}

function expectedSignature(authToken: string, url: string, params: Record<string, string>): string {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, key) => `${acc}${key}${params[key] ?? ""}`, url);
  return createHmac("sha1", authToken).update(payload, "utf8").digest("base64");
}

function matchesSignature(provided: Buffer, expected: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  return provided.length === expectedBytes.length && timingSafeEqual(provided, expectedBytes);
}

function withStandardPort(parsed: URL): string {
  if (parsed.port) return parsed.toString();
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return parsed.toString();
  const port = parsed.protocol === "https:" ? ":443" : ":80";
  const href = parsed.toString();
  const schemeEnd = href.indexOf("//");
  if (schemeEnd === -1) return href;
  const pathStart = href.indexOf("/", schemeEnd + 2);
  return pathStart === -1
    ? `${href}${port}`
    : `${href.slice(0, pathStart)}${port}${href.slice(pathStart)}`;
}

function withoutPort(parsed: URL): string {
  const copy = new URL(parsed);
  copy.port = "";
  return copy.toString();
}

export function validateTwilioSignature(input: {
  authToken: string | null | undefined;
  signatureHeader: string | null | undefined;
  url: string;
  params: Record<string, string>;
}): boolean {
  if (!input.authToken || !input.signatureHeader) return false;
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return false;
  }

  const provided = Buffer.from(input.signatureHeader, "utf8");
  const candidates = new Set<string>([input.url, withoutPort(parsed), withStandardPort(parsed)]);
  for (const candidate of candidates) {
    if (matchesSignature(provided, expectedSignature(input.authToken, candidate, input.params))) {
      return true;
    }
  }
  return false;
}
