import { isIP } from "node:net";

import { isBlockedAddress } from "@lobbystack/providers/crawling/urlSafety";

import { invalidRequest } from "./errors";

// Outbound webhooks go to customer-chosen URLs, so every send must refuse
// addresses inside our own network. This applies to cloud and self-hosted
// deployments alike. The check runs when an endpoint is saved and again on
// every send against the addresses DNS returns, and the connection is made to
// the address that was checked, so a DNS answer cannot change in between.

export type WebhookUrlPolicy = { allowHttp: boolean };

export function webhookUrlPolicy(environment: Readonly<Record<string, string | undefined>> = process.env): WebhookUrlPolicy {
  return { allowHttp: environment.NODE_ENV === "development" };
}

const blockedHostnames = [/^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i, /^metadata$/i, /^metadata\.google\.internal$/i];

/** Validates a URL before it is saved. Throws a 400 invalid_request error with a reason. */
export function assertWebhookUrlAllowed(value: string, policy: WebhookUrlPolicy = webhookUrlPolicy()): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidRequest("url must be an absolute URL.");
  }
  if (url.protocol !== "https:" && !(policy.allowHttp && url.protocol === "http:")) throw invalidRequest(policy.allowHttp ? "url must use https or http." : "url must use https.");
  if (url.username || url.password) throw invalidRequest("url must not contain a username or password.");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname || blockedHostnames.some((pattern) => pattern.test(hostname))) throw invalidRequest("url must point to a public host.");
  if (isIP(hostname) && isBlockedAddress(hostname)) throw invalidRequest("url must point to a public IP address.");
  return url;
}

// The guarded lookup lives with the crawler, which fetches sitemaps from customer sites the same way.
export { BlockedAddressError, createGuardedLookup } from "@lobbystack/providers/crawling/urlSafety";
