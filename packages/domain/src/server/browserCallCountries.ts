import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import type { DomainContext } from "./context";
import { numberRegistrationCountries } from "./numberRegistrationCountries";
import { numberCountries } from "./numberTrials";
import { recordProductEventBestEffort } from "./productEvents";

/**
 * The browser calls the country rule covers: the landing site's demo,
 * LobbyStack's own chat widget on that site, dashboard test calls and
 * prospect demos. A customer's widget isn't one: its visitors are the
 * customer's callers.
 */
export type CoveredBrowserCall = "landing_demo" | "host_site_widget" | "dashboard_test_call" | "prospect_demo";

/**
 * The countries a covered browser call may start from: the ones where the
 * deployment sells numbers, from the lists the number step reads, so a country
 * that opens or closes there opens or closes here too.
 */
export function browserCallCountries(env: NodeJS.ProcessEnv = process.env): string[] {
  return Array.from(new Set<string>([...numberCountries(env), ...numberRegistrationCountries(env)]));
}

/**
 * Whether a browser call may start. Only covered calls on the cloud are
 * restricted, and only when the edge told us the caller's country: a
 * self-hosted server or a local one has no trusted country and allows every
 * call. Cloudflare's `XX` (unknown) and `T1` (Tor) are never in the lists, so
 * they're refused. A dashboard test call for a business that already has a
 * number is allowed from anywhere, for owners who travel or use a VPN.
 *
 * The session route and the availability endpoint both ask this, so the
 * button a visitor sees and the call the server takes can't disagree.
 */
export function browserCallAllowed(input: { call: CoveredBrowserCall | null; country: string | undefined; businessHasPhoneNumber?: boolean; env?: NodeJS.ProcessEnv }): boolean {
  const env = input.env ?? process.env;
  if (!input.call || env.DEPLOYMENT_MODE?.trim() !== "cloud" || !input.country) return true;
  if (input.call === "dashboard_test_call" && input.businessHasPhoneNumber) return true;
  return browserCallCountries(env).includes(input.country.toUpperCase());
}

/**
 * Records a covered browser call refused for its country, so the host can
 * count demand by country. It keeps the call's kind and the country code, and
 * never the visitor, their address or their page. Never throws.
 */
export async function recordBrowserCallRefused(context: DomainContext, input: { businessId: string; call: CoveredBrowserCall; countryCode: string }): Promise<void> {
  await recordProductEventBestEffort(context, {
    name: "voice.browser_call_refused",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: { widgetKind: input.call, countryCode: input.countryCode },
  });
}
