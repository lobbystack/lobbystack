export function normalizeAuthEmail(value: string): string {
  return value.trim().toLowerCase();
}

// Domains reserved for documentation and testing (RFC 2606, RFC 6761). No
// mailbox there receives mail, and the mail provider rejects them for good.
const RESERVED_EMAIL_DOMAINS = ["example.com", "example.net", "example.org"];
const RESERVED_EMAIL_TLDS = ["test", "example", "invalid", "localhost"];

/** Whether an address's domain is reserved for documentation or testing, such as example.com or a `.test` name. */
export function isReservedEmailDomain(email: string): boolean {
  const domain = normalizeAuthEmail(email).split("@").pop()?.replace(/\.$/, "") ?? "";
  if (!domain) return false;
  if (RESERVED_EMAIL_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))) return true;
  return RESERVED_EMAIL_TLDS.includes(domain.slice(domain.lastIndexOf(".") + 1));
}

/**
 * Whether this deployment turns away a reserved address at sign-up and in
 * invitations: LobbyStack's cloud in production, whose mail provider rejects
 * them. Development and the e2e suite sign up with `.test` addresses. The
 * full-stack e2e run is a production cloud build that mails a local fake, so
 * it sets `E2E_ALLOW_RESERVED_EMAIL=true`.
 */
export function refusesReservedEmail(email: string, environment: Record<string, string | undefined> = process.env): boolean {
  return environment.NODE_ENV === "production" && environment.DEPLOYMENT_MODE?.trim() === "cloud" && environment.E2E_ALLOW_RESERVED_EMAIL !== "true" && isReservedEmailDomain(email);
}
