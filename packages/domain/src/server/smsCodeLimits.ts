import type { DomainContext } from "./context";

// Every verification code a caller can ask for, the website caller's code and
// the appointment change code, also counts against these Redis counters. They
// bound what a script that fakes visitors or callers can make us text: a
// business's codes in a day, and everyone's codes in an hour.

/** Codes one business may send in a day, across its callers. */
export const SMS_CODES_PER_BUSINESS_DAY = 100;
/** Codes all businesses together may send in an hour. */
export const SMS_CODES_PER_HOUR = 500;

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_SECONDS = 60 * 60;

/** One counter: `key` is hashed into the Redis key, and the window starts on a multiple of `windowSeconds`. */
export type SmsCodeLimit = { name: string; key: string; limit: number; windowSeconds: number };

/**
 * Counts one send against every limit at once, or against none when one is
 * full. Resolves 0 when it counted, or the 1-based index of the first full
 * limit. Throws when the store fails.
 */
export type SmsCodeCounter = (limits: readonly SmsCodeLimit[]) => Promise<number>;

export type SmsCodeSendRefusal = "business_limit" | "global_limit" | "unavailable";

/**
 * Counts one verification code against the business's daily limit and the
 * hourly limit across businesses. Null when the code may go out. A failing
 * store refuses, so an outage can't lift the limits. A context without a
 * counter allows the send outside production, for tests and local runs.
 */
export async function countSmsCodeSend(context: DomainContext, input: { businessId: string }): Promise<SmsCodeSendRefusal | null> {
  const counter = context.smsCodeCounter;
  if (!counter) return process.env.NODE_ENV === "production" ? "unavailable" : null;
  try {
    const full = await counter([
      { name: "business-day", key: input.businessId, limit: SMS_CODES_PER_BUSINESS_DAY, windowSeconds: DAY_SECONDS },
      { name: "all-hour", key: "all", limit: SMS_CODES_PER_HOUR, windowSeconds: HOUR_SECONDS },
    ]);
    if (full === 0) return null;
    const refusal = full === 1 ? "business_limit" : "global_limit";
    console.warn(`[sms-codes] refused a verification code: ${refusal}`);
    return refusal;
  } catch (error) {
    console.error("[sms-codes] couldn't count a verification code", error instanceof Error ? error.message : error);
    return "unavailable";
  }
}
