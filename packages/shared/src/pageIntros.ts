// The dashboard and partner console pages that open with an intro card the
// first time a person visits them. Migration 0206 keeps the cards each person
// has closed. The partner console's start with partner_.

export const PAGE_INTRO_IDS = ["inbox", "appointments", "agents", "rules", "channels", "knowledge", "agent_knowledge", "services", "employees", "analytics", "partner_packages", "partner_demos", "partner_templates", "partner_payments"] as const;

export type PageIntroId = (typeof PAGE_INTRO_IDS)[number];

/** The row that records a person's first dashboard visit, which shows no card. */
export const FIRST_DASHBOARD_VISIT = "dashboard";

/** Every key a person's row can hold: one per card, and the first visit. */
export const PAGE_INTRO_KEYS = [...PAGE_INTRO_IDS, FIRST_DASHBOARD_VISIT] as const;

export type PageIntroKey = (typeof PAGE_INTRO_KEYS)[number];

/**
 * The browser end-to-end server sets PAGE_INTROS_E2E_OPT_IN, so the specs
 * that don't test the cards, or the partner console's setup guide, never wait
 * behind one. A spec that does sets this cookie. Deployments leave the
 * variable unset and show both to everyone.
 */
export const PAGE_INTROS_E2E_COOKIE = "lobbystack_e2e_page_intros";

export function isPageIntroKey(value: unknown): value is PageIntroKey {
  return typeof value === "string" && (PAGE_INTRO_KEYS as readonly string[]).includes(value);
}
