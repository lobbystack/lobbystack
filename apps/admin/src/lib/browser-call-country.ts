import { browserCallAllowed, businessHasPhoneNumber, getBusinessSnapshotForAgent, hashWidgetKey, type CoveredBrowserCall } from "@lobbystack/domain";

import { MARKETING_CHAT_WIDGET_KEY } from "@/marketing/lib/chat-widget";

import { createWorkerDomainContext } from "./domain-context";
import { trustedClientCountry } from "./trusted-client-ip";

const HOST_SITE_WIDGET_KEY_HASH = hashWidgetKey(MARKETING_CHAT_WIDGET_KEY);

/**
 * Whether a widget key is LobbyStack's own chat on lobbystack.com, the one
 * widget whose calls the country rule covers.
 */
export function isHostSiteWidgetKeyHash(keyHash: string | null | undefined): boolean {
  return keyHash === HOST_SITE_WIDGET_KEY_HASH;
}

/** Which covered call this is, or null for one the rule leaves alone: a customer's widget. */
export function coveredBrowserCall(access: { dashboardTestCall: boolean; prospectDemoId?: string | undefined; publicDemo?: boolean | undefined; hostSiteWidget?: boolean | undefined }): CoveredBrowserCall | null {
  if (access.dashboardTestCall) return "dashboard_test_call";
  if (access.prospectDemoId) return "prospect_demo";
  if (access.publicDemo) return "landing_demo";
  if (access.hostSiteWidget) return "host_site_widget";
  return null;
}

/**
 * The rule for a request: its country from Cloudflare, when the deployment
 * trusts it, and the call it would start. Returns the country with the
 * answer, so a refusal can record it.
 */
export function browserCallAllowedForRequest(request: Request, call: CoveredBrowserCall | null, options: { businessHasPhoneNumber?: boolean } = {}): { allowed: boolean; country: string | undefined } {
  const country = trustedClientCountry(request);
  return { allowed: browserCallAllowed({ call, country, ...options }), country };
}

/**
 * Whether this browser may start the business's dashboard test call. It reads
 * the snapshot, as the session route does, only when the country alone would
 * refuse the call, to apply the exception for a business with a number.
 */
export async function dashboardTestCallAllowed(request: Request, businessId: string): Promise<boolean> {
  if (browserCallAllowedForRequest(request, "dashboard_test_call").allowed) return true;
  const snapshot = await getBusinessSnapshotForAgent(createWorkerDomainContext(), { businessId });
  return browserCallAllowedForRequest(request, "dashboard_test_call", { businessHasPhoneNumber: Boolean(snapshot && businessHasPhoneNumber(snapshot)) }).allowed;
}
