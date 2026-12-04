import { parsePhoneNumberFromString, type NumberType } from "libphonenumber-js/max";

import { isTransferCountry, isTransferPhone, isUsCanadaOrPuertoRicoPhone } from "@lobbystack/shared";

/**
 * The longest a call we forward or transfer through TwiML or TeXML runs. The
 * carrier's default is four hours, and these calls use no plan minutes, so a
 * forward to a number someone is paid to receive calls on could run up
 * hours of charges per call.
 */
export const FORWARDED_CALL_LIMIT_SECONDS = 30 * 60;

/**
 * Number types that pay whoever receives the call, or that hide where it
 * rings, which is how toll fraud makes money: UK 09, 087 and 070 numbers,
 * US 900 and 500 numbers, French 089, German 0180 and their equivalents.
 * UAN (UK 03, Dutch 088) and VoIP numbers stay allowed: businesses use them
 * as ordinary lines, and they cost about what a landline does.
 */
const REFUSED_NUMBER_TYPES: ReadonlySet<NumberType> = new Set(["PREMIUM_RATE", "SHARED_COST", "PERSONAL_NUMBER"]);

export type TransferPhoneRefusal = "country" | "number_type";

/**
 * Why calls can't be forwarded or transferred to this E.164 number, or null
 * when they can. "country" is a country Twilio can't call, including those
 * that share a calling code with an allowed one, such as Jersey on +44.
 * "number_type" is a premium-rate, shared-cost or personal number.
 */
export function transferPhoneRefusal(phone: string): TransferPhoneRefusal | null {
  if (!isTransferPhone(phone)) return "country";
  const parsed = parsePhoneNumberFromString(phone);
  // A number libphonenumber can't place falls back to the calling code, which matched.
  if (parsed?.country && !isTransferCountry(parsed.country)) return "country";
  const type = parsed?.getType();
  return type && REFUSED_NUMBER_TYPES.has(type) ? "number_type" : null;
}

/** The country an E.164 number belongs to, or undefined when libphonenumber can't place it. */
export function phoneCountry(phone: string): string | undefined {
  return parsePhoneNumberFromString(phone)?.country;
}

/** Whether calls can be forwarded or transferred to this number. */
export function isAllowedTransferPhone(phone: string): boolean {
  return transferPhoneRefusal(phone) === null;
}

/**
 * During a free number trial, the numbers calls can go to besides the
 * business's verified mobile: ordinary numbers in the US, Canada and Puerto
 * Rico, where calling out costs least.
 */
export function isTrialTransferPhone(phone: string): boolean {
  return isUsCanadaOrPuertoRicoPhone(phone) && isAllowedTransferPhone(phone);
}
