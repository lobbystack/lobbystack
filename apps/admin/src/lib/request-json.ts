import { BROWSER_TIMEZONE_HEADER, currentBrowserTimezone } from "./browser-timezone";

/**
 * Fetches JSON from the dashboard's API. A failed response throws an Error
 * with the API's message, its `code`, and the whole body as `payload` for
 * answers that carry more, such as the contact a duplicate phone belongs to.
 * Requests to the dashboard's own API carry the browser's time zone, which
 * picks the country numbers come from.
 */
export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const zone = url.startsWith("/") && !url.startsWith("//") ? currentBrowserTimezone() : undefined;
  const response = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(zone ? { [BROWSER_TIMEZONE_HEADER]: zone } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string; code?: string } & Record<string, unknown> | null;
    throw Object.assign(new Error(payload?.error ?? "Request failed."), payload?.code ? { code: payload.code } : {}, payload ? { payload } : {});
  }

  return await response.json() as T;
}
