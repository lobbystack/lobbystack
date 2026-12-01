/**
 * The header the dashboard sends its browser's IANA time zone in. Numbers come
 * only from the country that zone belongs to, so the number routes read it.
 */
export const BROWSER_TIMEZONE_HEADER = "x-browser-timezone";

// IANA names are letters, digits, "_", "-", "+" and "/", such as America/Port-au-Prince or Etc/GMT+5.
const IANA_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

/** The browser's time zone, or undefined outside a browser or when it has none. */
export function currentBrowserTimezone(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && IANA_ZONE.test(zone) ? zone : undefined;
  } catch {
    return undefined;
  }
}

/** The time zone a dashboard request carries, or null when it sends none or something that isn't a zone name. */
export function requestBrowserTimezone(request: Request): string | null {
  const zone = request.headers.get(BROWSER_TIMEZONE_HEADER)?.trim();
  return zone && IANA_ZONE.test(zone) ? zone : null;
}
