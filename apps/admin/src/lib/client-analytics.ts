import posthog from "posthog-js";

import { DEFAULT_POSTHOG_HOST } from "../../csp";
import {
  consumeAnalyticsHandoffFromLocation,
  hasPersistedIdentifiedUser,
  isSensitiveAnalyticsRoute,
  readPendingAnalyticsHandoff,
  savePendingAnalyticsHandoff,
} from "./analytics-handoff";
import { sanitizeAnalyticsProperties } from "./analytics-sanitize";
import { sendBrowserErrorsTo } from "./browser-error-reporting";

const projectToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
const apiHost = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST;

/**
 * Starts PostHog in the browser, once. `ProductAnalytics` calls this on the
 * host's pages, before the page below it renders, and never on a partner's, so
 * a partner's visitors never reach the host's analytics domain. The website
 * widget loads neither, so a visitor on a business's site doesn't download
 * PostHog. PostHog starts opted out and capture is only enabled for an
 * operator whose workspace has telemetry on, or on the partner console, whose
 * partner has, so nothing is collected before that decision is made.
 * Consent, session recording, and identity are controlled by
 * `ProductAnalytics`.
 */
export function initializeClientAnalytics(): void {
  if (typeof window === "undefined" || !projectToken) return;
  const incomingHandoff = consumeAnalyticsHandoffFromLocation();
  const identified = hasPersistedIdentifiedUser(projectToken);
  if (incomingHandoff && (!identified || isSensitiveAnalyticsRoute(window.location.pathname))) {
    savePendingAnalyticsHandoff(incomingHandoff);
  }
  if (!posthog.__loaded) {
    const handoff = identified ? null : (incomingHandoff ?? readPendingAnalyticsHandoff());
    posthog.init(projectToken, {
      api_host: apiHost,
      ui_host: "https://us.posthog.com",
      defaults: "2026-05-30",
      autocapture: false,
      // ProductAnalytics turns this on with consent, once the bundled code has
      // loaded. Its events carry the clicked element, whose text can be a
      // customer's, so that text and those attributes stay out of them. Neither
      // setting touches replays, which `session_recording` masks.
      capture_dead_clicks: false,
      mask_all_text: true,
      mask_all_element_attributes: true,
      capture_exceptions: false,
      // Session recording is masked in the DOM before it leaves the browser, and
      // sensitive routes stop the recorder outright.
      session_recording: { maskTextSelector: ".ph-mask" },
      capture_pageview: "history_change",
      capture_pageleave: "if_capture_pageview",
      capture_performance: { web_vitals: true, network_timing: false, web_vitals_attribution: false },
      // Read and write the cookie lobbystack.com sets once a visitor consents, so
      // the anonymous id from the landing site reaches identify() and is merged
      // into the operator. `cookieWinsOnConflict` ensures the shared cookie beats
      // stale per-origin localStorage across subdomains even while `defaults` stays
      // pinned to 2026-05-30.
      persistence: "localStorage+cookie",
      cross_subdomain_cookie: true,
      cookieWinsOnConflict: true,
      opt_out_capturing_by_default: true,
      save_campaign_params: true,
      save_referrer: true,
      ...(handoff ? { bootstrap: { distinctID: handoff.distinctID, sessionID: handoff.sessionID } } : {}),
      before_send: event => {
        if (!event) return null;
        if (posthog.has_opted_out_capturing()) return null;
        sanitizeAnalyticsProperties(event.properties);
        return event;
      },
    });
    // PostHog stores an opt-in and starts opted in from it on the next page
    // load, despite opt_out_capturing_by_default, and captures that page a
    // tick later. Withdraw it first, so a page whose business or partner has
    // telemetry off, such as the console after a business that has it on,
    // sends nothing. ProductAnalytics opts in again where consent allows, and
    // PostHog then captures the page once.
    if (!posthog.has_opted_out_capturing()) posthog.opt_out_capturing();
  }
  sendBrowserErrorsTo(posthog);
}
