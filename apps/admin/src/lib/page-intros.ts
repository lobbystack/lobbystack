import { listSeenPageIntros, type DomainContext } from "@lobbystack/domain";
import { PAGE_INTROS_E2E_COOKIE, type PageIntroKey } from "@lobbystack/shared";

type Cookies = { get(name: string): { value: string } | undefined };

/**
 * Whether first-visit help may show: the intro cards, and the partner
 * console's setup guide. The browser end-to-end server keeps both away from
 * the specs that don't ask for them with the cookie.
 */
export function showsFirstVisitHelp(cookies: Cookies, environment: Record<string, string | undefined> = process.env): boolean {
  return environment.PAGE_INTROS_E2E_OPT_IN !== "true" || cookies.get(PAGE_INTROS_E2E_COOKIE)?.value === "on";
}

/**
 * The intro cards the signed-in person has closed, which the dashboard and
 * partner console layouts hand to their shell with the first page, or null
 * when no card may show. A failed read shows none rather than every card again.
 */
export async function loadSeenPageIntros(domain: DomainContext, userId: string, cookies: Cookies, environment: Record<string, string | undefined> = process.env): Promise<PageIntroKey[] | null> {
  if (!showsFirstVisitHelp(cookies, environment)) return null;
  return await listSeenPageIntros(domain, userId).catch(() => null);
}
