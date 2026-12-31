import type { RuntimeLocale } from "@lobbystack/shared";

import { FORWARDED_CALL_LIMIT_SECONDS } from "../telephony/transferPhone";

// The TwiML behind staff answers first. See docs/specs/staff-answers-first.md.

const XML_PROLOG = '<?xml version="1.0" encoding="UTF-8"?>';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attrs(values: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) parts.push(`${key}="${escapeXml(String(value))}"`);
  }
  return parts.length ? ` ${parts.join(" ")}` : "";
}

function element(tag: string, attributes: Record<string, string | number | boolean | undefined>, inner?: string): string {
  const formatted = attrs(attributes);
  return inner === undefined ? `<${tag}${formatted}/>` : `<${tag}${formatted}>${inner}</${tag}>`;
}

function responseXml(children: string[]): string {
  const body = children.filter(Boolean).join("");
  return body ? `${XML_PROLOG}<Response>${body}</Response>` : `${XML_PROLOG}<Response/>`;
}

/** Amazon Polly has no Serbian, Vietnamese, Tagalog or Ukrainian voice, so those businesses' staff hear the English prompt and callers hear no message. */
const SAY_VOICES: Partial<Record<RuntimeLocale, { voice: `Polly.${string}`; language: string }>> = {
  en: { voice: "Polly.Joanna-Neural", language: "en-US" },
  fr: { voice: "Polly.Gabrielle-Neural", language: "fr-CA" },
  es: { voice: "Polly.Mia-Neural", language: "es-MX" },
  de: { voice: "Polly.Vicki-Neural", language: "de-DE" },
  pt: { voice: "Polly.Camila-Neural", language: "pt-BR" },
  it: { voice: "Polly.Bianca-Neural", language: "it-IT" },
  nl: { voice: "Polly.Laura-Neural", language: "nl-NL" },
  pl: { voice: "Polly.Ola-Neural", language: "pl-PL" },
  tr: { voice: "Polly.Burcu-Neural", language: "tr-TR" },
  sv: { voice: "Polly.Elin-Neural", language: "sv-SE" },
  // Polly has no neural Russian voice.
  ru: { voice: "Polly.Tatyana", language: "ru-RU" },
};

type StaffPromptCopy = { withCaller: (business: string, caller: string) => string; withheld: (business: string) => string };

const STAFF_PROMPTS: Partial<Record<RuntimeLocale, StaffPromptCopy>> & { en: StaffPromptCopy } = {
  en: { withCaller: (business, caller) => `Call for ${business} from ${caller}. Press 1 to answer.`, withheld: (business) => `Call for ${business} from a private number. Press 1 to answer.` },
  fr: { withCaller: (business, caller) => `Appel pour ${business} de ${caller}. Appuyez sur 1 pour répondre.`, withheld: (business) => `Appel pour ${business} d'un numéro masqué. Appuyez sur 1 pour répondre.` },
  es: { withCaller: (business, caller) => `Llamada para ${business} de ${caller}. Pulse 1 para contestar.`, withheld: (business) => `Llamada para ${business} de un número privado. Pulse 1 para contestar.` },
  de: { withCaller: (business, caller) => `Anruf für ${business} von ${caller}. Drücken Sie die 1, um anzunehmen.`, withheld: (business) => `Anruf für ${business} von einer unterdrückten Nummer. Drücken Sie die 1, um anzunehmen.` },
  pt: { withCaller: (business, caller) => `Chamada para ${business} de ${caller}. Pressione 1 para atender.`, withheld: (business) => `Chamada para ${business} de um número privado. Pressione 1 para atender.` },
  it: { withCaller: (business, caller) => `Chiamata per ${business} da ${caller}. Premi 1 per rispondere.`, withheld: (business) => `Chiamata per ${business} da un numero privato. Premi 1 per rispondere.` },
  nl: { withCaller: (business, caller) => `Oproep voor ${business} van ${caller}. Druk op 1 om op te nemen.`, withheld: (business) => `Oproep voor ${business} van een afgeschermd nummer. Druk op 1 om op te nemen.` },
  pl: { withCaller: (business, caller) => `Połączenie do ${business} od ${caller}. Naciśnij 1, aby odebrać.`, withheld: (business) => `Połączenie do ${business} z numeru zastrzeżonego. Naciśnij 1, aby odebrać.` },
  tr: { withCaller: (business, caller) => `${business} için ${caller} numarasından arama. Cevaplamak için 1'e basın.`, withheld: (business) => `${business} için gizli numaradan arama. Cevaplamak için 1'e basın.` },
  sv: { withCaller: (business, caller) => `Samtal till ${business} från ${caller}. Tryck 1 för att svara.`, withheld: (business) => `Samtal till ${business} från ett dolt nummer. Tryck 1 för att svara.` },
  ru: { withCaller: (business, caller) => `Звонок для ${business} от ${caller}. Нажмите 1, чтобы ответить.`, withheld: (business) => `Звонок для ${business} со скрытого номера. Нажмите 1, чтобы ответить.` },
};

/** How long a staff member gets to press 1 after each reading of the prompt. A phone's voicemail never presses it. */
const PRESS_SECONDS = 6;

/** Twilio adds this much to every <Dial> timeout. */
const DIAL_TIMEOUT_BUFFER_SECONDS = 5;
const DIAL_TIMEOUT_MIN_SECONDS = 5;

/** The longest a staff-answered call runs: the limit on every call Twilio bridges without the agent. */
export const STAFF_CALL_LIMIT_SECONDS = FORWARDED_CALL_LIMIT_SECONDS;

function sayElement(locale: RuntimeLocale, text: string | undefined): string {
  const voice = SAY_VOICES[locale];
  if (!text || !voice) return "";
  return element("Say", voice, escapeXml(text));
}

export function rejectTwiml(): string {
  return responseXml([element("Reject", { reason: "busy" })]);
}

export function hangupTwiml(): string {
  return responseXml([element("Hangup", {})]);
}

/** Ends a webhook with nothing to do: a call the caller already left, or a staff member who pressed 1, which bridges the call. */
export function emptyTwiml(): string {
  return responseXml([]);
}

/**
 * Forwards a call the agent won't take. Twilio's default limit is four hours,
 * and the call uses no plan minutes. Twilio posts to `actionUrl` when the
 * forward ends, whoever hangs up, which frees its slot in the plan's calls at once.
 */
export function forwardTwiml(to: string, actionUrl?: string): string {
  return responseXml([
    element("Dial", { timeLimit: FORWARDED_CALL_LIMIT_SECONDS, ...(actionUrl ? { action: actionUrl, method: "POST" } : {}) }, escapeXml(to)),
  ]);
}

/** The optional message, then the staff phone. The caller hears ringing, and the staff leg answers `promptUrl` before it bridges. */
export function ringStaffTwiml(input: { staffPhone: string; ringSeconds: number; message?: string | undefined; locale: RuntimeLocale; actionUrl: string; promptUrl: string }): string {
  const number = element("Number", { url: input.promptUrl, method: "POST" }, escapeXml(input.staffPhone));
  const dial = element(
    "Dial",
    { answerOnBridge: true, action: input.actionUrl, method: "POST", timeout: Math.max(DIAL_TIMEOUT_MIN_SECONDS, input.ringSeconds - DIAL_TIMEOUT_BUFFER_SECONDS), timeLimit: STAFF_CALL_LIMIT_SECONDS },
    number,
  );
  return responseXml([sayElement(input.locale, input.message), dial]);
}

/**
 * Hands the call to GPT-Live. X-LobbyStack-Called is how /api/webhooks/openai/live
 * learns the dialled number, and `referUrl` is how a transfer leaves this leg:
 * without it, Twilio refuses the REFER with error 13802.
 */
export function dialAgentTwiml(input: { sipAddress: string; called: string; message?: string | undefined; locale: RuntimeLocale; actionUrl: string; referUrl: string }): string {
  const sip = element("Sip", {}, escapeXml(`${input.sipAddress}?X-LobbyStack-Called=tel:${input.called}`));
  const dial = element(
    "Dial",
    { answerOnBridge: true, action: input.actionUrl, method: "POST", referUrl: input.referUrl, referMethod: "POST" },
    sip,
  );
  return responseXml([sayElement(input.locale, input.message), dial]);
}

/** Reads a phone number digit by digit, which is how a person takes it down. */
function spokenPhone(phone: string): string {
  return phone.replace(/\D/g, "").split("").join(", ");
}

/** What the staff leg hears. It hangs up unless someone presses 1, so a voicemail greeting leaves the call to the agent. */
export function staffPromptTwiml(input: { business: string; caller: { name?: string | null | undefined; phone?: string | undefined }; locale: RuntimeLocale; pressUrl: string }): string {
  const copy = STAFF_PROMPTS[input.locale] ?? STAFF_PROMPTS.en;
  const who = input.caller.name?.trim() || (input.caller.phone ? spokenPhone(input.caller.phone) : undefined);
  const text = who ? copy.withCaller(input.business, who) : copy.withheld(input.business);
  const voice = SAY_VOICES[input.locale] ?? SAY_VOICES.en!;
  const gather = element(
    "Gather",
    { numDigits: 1, timeout: PRESS_SECONDS, action: input.pressUrl, method: "POST" },
    element("Say", { ...voice, loop: 2 }, escapeXml(text)),
  );
  return responseXml([gather, element("Hangup", {})]);
}

export function staffPressTwiml(digits: string | undefined): string {
  return digits === "1" ? emptyTwiml() : hangupTwiml();
}

/** Dials the target the agent chose. Twilio sends it as a phone number or a SIP or tel URI. */
export function referTwiml(target: string): string {
  return responseXml([element("Dial", { answerOnBridge: true, timeLimit: FORWARDED_CALL_LIMIT_SECONDS }, escapeXml(target))]);
}

/** Whether the call is over for the caller: Twilio runs no more TwiML, so a webhook has nothing to answer with. */
function callerGone(params: Record<string, string | undefined>): boolean {
  return params.CallStatus === "completed" || params.CallStatus === "canceled";
}

/**
 * How a ring of the staff phone ended. Only DialBridged says a person took the
 * call: Twilio reports DialCallStatus=completed when a voicemail answers and
 * nobody presses 1.
 */
export function staffDialOutcome(params: Record<string, string | undefined>): "accepted" | "caller_gone" | "handover" {
  if (params.DialBridged === "true") return "accepted";
  return callerGone(params) ? "caller_gone" : "handover";
}

/**
 * How the <Sip> leg to GPT-Live ended. GPT-Live refusing the call reaches this
 * as a failed DialCallStatus. DialSipResponseCode says why when Twilio sends it,
 * and only a 603, a blocked caller, changes the answer: a 503 or 486, or a
 * refusal with no code, goes to the same fallback a trunk's refused call does.
 */
export function agentDialOutcome(params: Record<string, string | undefined>): "finished" | "blocked" | "refused" {
  if (params.DialBridged === "true" || params.DialCallStatus === "completed" || callerGone(params)) return "finished";
  return params.DialSipResponseCode === "603" ? "blocked" : "refused";
}

/** The phone number in a REFER's target, or undefined when it holds none: `+14165550100`, `tel:+14165550100` or `<sip:+14165550100@host>`. */
export function referTargetPhone(target: string | undefined): string | undefined {
  const digits = /(?:^|[:<])(\+?\d{6,15})(?=$|[@;>?])/.exec(target?.trim() ?? "")?.[1];
  if (!digits) return undefined;
  return digits.startsWith("+") ? digits : `+${digits}`;
}
