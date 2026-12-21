// What a GPT-Live call's SIP headers looked like when the webhook routed it,
// without any value from them. OpenAI passes the INVITE's headers through as
// caller metadata, not authorization, so this shows what each carrier really
// sends before routing trusts one header over another. See docs/voice/runtime.md.

type SipHeader = { name: string; value: string };

/** The headers whose numbers can pick the business, in the order the webhook tries them. */
export const DIALLED_HEADERS = ["diversion", "to", "p-called-party-id", "history-info", "x-lobbystack-called"] as const;

export type RoutedBy = (typeof DIALLED_HEADERS)[number] | "x-telnyx-connection-id" | "none";

// Only these header names are reported. A header outside the list counts in
// otherHeaderCount, so an unknown header can't put its name in the event.
const REPORTED_HEADERS = new Set<string>([
  ...DIALLED_HEADERS,
  "from",
  "p-asserted-identity",
  "remote-party-id",
  "privacy",
  "contact",
  "user-agent",
  "x-twilio-callsid",
  "x-telnyx-connection-id",
]);

const COUNT_KEYS = {
  diversion: "diversionNumbers",
  to: "toNumbers",
  "p-called-party-id": "pCalledPartyIdNumbers",
  "history-info": "historyInfoNumbers",
  "x-lobbystack-called": "lobbystackCalledNumbers",
} as const satisfies Record<(typeof DIALLED_HEADERS)[number], string>;

export type SipRoutingEvidence = {
  carrier: "twilio" | "telnyx" | "unknown";
  routedBy: RoutedBy;
  headers: string[];
  otherHeaderCount: number;
  twilioCallSid: boolean;
  telnyxConnection: boolean;
  /** Whether X-Telnyx-Connection-id names the routed number's connection. Null without the header or a routed number, or when the check failed. */
  telnyxConnectionMatches: boolean | null;
  /** Whether a header other than To picked the number. Null when nothing routed. */
  routedOutsideTo: boolean | null;
  /** No routing header held a number and no connection named one. */
  noNumber: boolean;
} & Record<(typeof COUNT_KEYS)[keyof typeof COUNT_KEYS], number>;

// SIP "To"/"From" headers look like `<sip:+15551234567@host>`, `"Name" <sip:...>`
// or `tel:+1555...`, and one header can list several, comma-separated. Carriers
// sometimes drop the "+", so restore it.
export function phonesFromSipHeader(value: string | undefined): string[] {
  return [...(value ?? "").matchAll(/(?:sip|tel):(\+?\d{6,15})\b/g)].map(([, digits = ""]) => digits.startsWith("+") ? digits : `+${digits.length === 10 ? `1${digits}` : digits}`);
}

/**
 * Whether SIP forwarding headers show the same call looping back through this
 * deployment: a repeated number in Diversion, or our dialled number appearing
 * more than once in History-Info. Checked separately so a carrier that sends
 * both headers for a single forward never looks like a loop.
 */
export function hasSipForwardingLoop(headers: readonly SipHeader[], dialledPhone: string): boolean {
  const diversionPhones = headers
    .filter((header) => header.name.toLowerCase() === "diversion")
    .flatMap((header) => phonesFromSipHeader(header.value));
  if (new Set(diversionPhones).size < diversionPhones.length) return true;
  const historyPhones = headers
    .filter((header) => header.name.toLowerCase() === "history-info")
    .flatMap((header) => phonesFromSipHeader(header.value));
  return historyPhones.filter((phone) => phone === dialledPhone).length > 1;
}

export function sipRoutingEvidence(headers: readonly SipHeader[], input: { routedBy: RoutedBy; noNumber: boolean; telnyxConnectionMatches: boolean | null }): SipRoutingEvidence {
  const names = headers.map((header) => header.name.toLowerCase());
  const reported = [...new Set(names.filter((name) => REPORTED_HEADERS.has(name)))].sort();
  const twilio = names.some((name) => name.startsWith("x-twilio-"));
  const telnyx = names.some((name) => name.startsWith("x-telnyx-"));
  const counts = Object.fromEntries(DIALLED_HEADERS.map((name) => [
    COUNT_KEYS[name],
    headers.filter((header) => header.name.toLowerCase() === name).reduce((total, header) => total + phonesFromSipHeader(header.value).length, 0),
  ])) as Record<(typeof COUNT_KEYS)[keyof typeof COUNT_KEYS], number>;
  return {
    carrier: twilio === telnyx ? "unknown" : twilio ? "twilio" : "telnyx",
    routedBy: input.routedBy,
    headers: reported,
    otherHeaderCount: names.filter((name) => !REPORTED_HEADERS.has(name)).length,
    ...counts,
    twilioCallSid: names.includes("x-twilio-callsid"),
    telnyxConnection: names.includes("x-telnyx-connection-id"),
    telnyxConnectionMatches: input.telnyxConnectionMatches,
    routedOutsideTo: input.routedBy === "none" ? null : input.routedBy !== "to",
    noNumber: input.noNumber,
  };
}
