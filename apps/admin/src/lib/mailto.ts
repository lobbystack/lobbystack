// Characters that would end the address in a mailto: link or add headers to it, such as ?cc= or &body=.
const UNSAFE = new Set([..."?&#%,;:<>\"'()[]\\/"]);

/**
 * A mailto: link to one plain address, or null when the value isn't one. A
 * caller supplies the address, so anything that could add recipients, a
 * subject or a body to the link, or isn't a single address, gets no link.
 */
export function mailtoHref(value: string | null | undefined): string | null {
  const email = value?.trim() ?? "";
  if (!email || email.length > 254) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  for (const character of email) if (UNSAFE.has(character) || /\s/u.test(character)) return null;
  return `mailto:${encodeURIComponent(email.slice(0, at))}@${encodeURIComponent(email.slice(at + 1))}`;
}
