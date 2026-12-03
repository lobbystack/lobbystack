import { isBlockedBrowserTimezone } from "@lobbystack/domain";

import { BROWSER_TIMEZONE_HEADER } from "./browser-timezone";
import { runtimeDeploymentMode } from "./deployment-mode";

/**
 * Whether the hosted cloud refuses this sign-up because the browser's time zone
 * is in a blocked country (BLOCKED_COUNTRIES). Google signs in and signs up
 * through the same path, so it's refused there too. A self-hosted install
 * decides who signs up on its own server, so the list isn't its.
 */
export function refusesSignupCountry(path: string, headers: Headers | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
  if (path !== "/sign-up/email" && path !== "/sign-in/social") return false;
  return runtimeDeploymentMode(env) === "cloud" && isBlockedBrowserTimezone(headers?.get(BROWSER_TIMEZONE_HEADER));
}
