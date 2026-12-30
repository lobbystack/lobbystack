import { isPublicRoutePath, stripLocalePrefix } from "./locale-path";
import { isFreshPendingRecord } from "./pending-analytics";

export const ANALYTICS_HANDOFF_STORAGE_KEY = "lobbystack.posthog-handoff";

const SENSITIVE_APP_ROUTE_PATTERN = /^\/(demos|embed)(\/|$)/;

/** Authentication, prospect demo, and widget surfaces never capture or record. */
export function isSensitiveAnalyticsRoute(pathname: string): boolean {
  return isPublicRoutePath(pathname) || SENSITIVE_APP_ROUTE_PATTERN.test(stripLocalePrefix(pathname));
}

const DISTINCT_ID_PARAM = "ph_did";
const SESSION_ID_PARAM = "ph_sid";
const DISTINCT_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_MAX_AGE_MS = 24 * 60 * 60_000;
const SESSION_FUTURE_SKEW_MS = 60_000;

export type AnalyticsHandoff = {
  distinctID: string;
  sessionID: string;
};

export function isValidAnalyticsDistinctId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "$posthog_cookieless" &&
    DISTINCT_ID_PATTERN.test(value)
  );
}

/**
 * Matches posthog-js's UUIDv7 session ID constraints: valid v7 format,
 * timestamp not in the future (within 60s skew), and within the 24h max
 * session lifetime.
 */
export function isValidAnalyticsSessionId(value: unknown, now = Date.now()): value is string {
  if (typeof value !== "string" || !UUID_V7_PATTERN.test(value)) return false;
  const hex = value.replaceAll("-", "");
  const timestampMs = Number.parseInt(hex.slice(0, 12), 16);
  if (!Number.isFinite(timestampMs)) return false;
  return timestampMs <= now + SESSION_FUTURE_SKEW_MS && timestampMs >= now - SESSION_MAX_AGE_MS;
}

/**
 * Appends `#ph_did=...&ph_sid=...` to an http(s) link without an existing hash
 * so PostHog identity and session continuity survive full-page navigations
 * without writing browser storage prior to consent.
 */
export function appendAnalyticsHandoffHash(
  href: string,
  handoff: AnalyticsHandoff,
  baseHref: string,
  now = Date.now(),
): string | null {
  if (!isValidAnalyticsDistinctId(handoff.distinctID) || !isValidAnalyticsSessionId(handoff.sessionID, now)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(href, baseHref);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hash) return null;
  const params = new URLSearchParams();
  params.set(DISTINCT_ID_PARAM, handoff.distinctID);
  params.set(SESSION_ID_PARAM, handoff.sessionID);
  url.hash = params.toString();
  return url.toString();
}

type HandoffWindow = {
  location?: Pick<Location, "hash" | "pathname" | "search">;
  history?: Pick<History, "replaceState" | "state">;
};

/**
 * Reads and immediately removes `ph_did` and `ph_sid` from `window.location.hash`
 * via `history.replaceState` before PostHog initializes, keeping `$current_url`
 * and the address bar clean.
 */
export function consumeAnalyticsHandoffFromLocation(
  win: HandoffWindow | undefined = typeof window !== "undefined" ? window : undefined,
  now = Date.now(),
): AnalyticsHandoff | null {
  const hash = win?.location?.hash;
  if (!hash || (!hash.includes(`${DISTINCT_ID_PARAM}=`) && !hash.includes(`${SESSION_ID_PARAM}=`))) {
    return null;
  }

  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const distinctID = params.get(DISTINCT_ID_PARAM);
  const sessionID = params.get(SESSION_ID_PARAM);
  params.delete(DISTINCT_ID_PARAM);
  params.delete(SESSION_ID_PARAM);

  try {
    const remaining = params.toString();
    const cleanUrl = `${win.location?.pathname ?? "/"}${win.location?.search ?? ""}${remaining ? `#${remaining}` : ""}`;
    win.history?.replaceState?.(win.history.state, "", cleanUrl);
  } catch {
    // History replacement can throw in restricted browser contexts.
  }

  if (!isValidAnalyticsDistinctId(distinctID) || !isValidAnalyticsSessionId(sessionID, now)) {
    return null;
  }

  return { distinctID, sessionID };
}

/**
 * Persists an incoming marketing handoff in the app origin's `sessionStorage`
 * across auth redirects (such as Google OAuth and post-signup reload) until
 * tenant telemetry consent resolves on the dashboard or onboarding pages.
 */
export function savePendingAnalyticsHandoff(handoff: AnalyticsHandoff): void {
  if (!isValidAnalyticsDistinctId(handoff.distinctID) || !isValidAnalyticsSessionId(handoff.sessionID)) {
    return;
  }
  try {
    window.sessionStorage.setItem(
      ANALYTICS_HANDOFF_STORAGE_KEY,
      JSON.stringify({ distinctID: handoff.distinctID, sessionID: handoff.sessionID, createdAt: Date.now() }),
    );
  } catch {
    // Analytics must never block navigation or authentication.
  }
}

export function readPendingAnalyticsHandoff(now = Date.now()): AnalyticsHandoff | null {
  try {
    const raw = window.sessionStorage.getItem(ANALYTICS_HANDOFF_STORAGE_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw) as { distinctID?: unknown; sessionID?: unknown; createdAt?: unknown };
    if (
      !isFreshPendingRecord(record) ||
      !isValidAnalyticsDistinctId(record.distinctID) ||
      !isValidAnalyticsSessionId(record.sessionID, now)
    ) {
      window.sessionStorage.removeItem(ANALYTICS_HANDOFF_STORAGE_KEY);
      return null;
    }
    return { distinctID: record.distinctID, sessionID: record.sessionID };
  } catch {
    return null;
  }
}

export function clearPendingAnalyticsHandoff(): void {
  try {
    window.sessionStorage.removeItem(ANALYTICS_HANDOFF_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in hardened browser contexts.
  }
}

function isIdentifiedPostHogPayload(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { $user_state?: unknown };
    return parsed?.$user_state === "identified";
  } catch {
    return false;
  }
}

function readCookieValue(name: string): string | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const raw = trimmed.slice(prefix.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/**
 * Checks whether PostHog's browser storage already holds an identified operator
 * for this project token, so an anonymous marketing handoff never clobbers an
 * active identified session.
 */
export function hasPersistedIdentifiedUser(projectToken: string): boolean {
  if (typeof window === "undefined" || !projectToken) return false;
  const key = `ph_${projectToken}_posthog`;
  try {
    if (isIdentifiedPostHogPayload(window.localStorage.getItem(key))) return true;
  } catch {
    // Ignore blocked localStorage.
  }
  try {
    if (isIdentifiedPostHogPayload(readCookieValue(key))) return true;
  } catch {
    // Ignore blocked cookies.
  }
  return false;
}
