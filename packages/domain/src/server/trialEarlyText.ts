import { and, desc, eq } from "drizzle-orm";

import { numberTrials, phoneNumbers, type DatabaseTransaction } from "@lobbystack/db";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { recordProductEventInTransaction } from "./productEvents";

/**
 * How soon after its claim a text to a free trial number looks like someone
 * claimed the number to receive another service's verification code.
 */
export const TRIAL_EARLY_TEXT_WINDOW_MS = 30 * 60_000;

export type SmsSenderKind = "short_code" | "alphanumeric" | "phone_number";

/**
 * What sent a text: a short code (a few digits, as services send codes
 * from), an alphanumeric sender ID (a name such as a brand), or a phone number.
 */
export function smsSenderKind(from: string): SmsSenderKind {
  const sender = from.trim();
  if (/[a-z]/i.test(sender)) return "alphanumeric";
  const digits = sender.replace(/\D/g, "");
  // Short codes run 3 to 8 digits and carriers send them without a +. An
  // E.164 number has a + and at least 7 digits.
  if (digits.length > 0 && (sender.startsWith("+") ? digits.length <= 6 : digits.length <= 8)) return "short_code";
  return "phone_number";
}

/**
 * Records ops.trial_number_early_text when a running free trial's number gets
 * a text within 30 minutes of the trial's claim. It reports the business, the
 * minutes since the claim and the kind of sender, never the text or a phone
 * number, and changes nothing about the trial or the number. Returns whether
 * the text came that early.
 */
export async function recordTrialEarlyTextInTransaction(tx: DatabaseTransaction, input: { businessId: string; to: string; from: string; receivedAt?: Date }): Promise<boolean> {
  const trial = (await tx.select({ claimedAt: numberTrials.createdAt })
    .from(numberTrials)
    .innerJoin(phoneNumbers, eq(phoneNumbers.id, numberTrials.phoneNumberId))
    .where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.status, "active"), eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.e164, input.to)))
    .orderBy(desc(numberTrials.createdAt))
    .limit(1))[0];
  if (!(trial?.claimedAt instanceof Date)) return false;
  const elapsedMs = (input.receivedAt ?? new Date()).getTime() - trial.claimedAt.getTime();
  if (elapsedMs < 0 || elapsedMs > TRIAL_EARLY_TEXT_WINDOW_MS) return false;
  await recordProductEventInTransaction(tx, {
    name: "ops.trial_number_early_text",
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    businessId: input.businessId,
    actorType: "worker",
    properties: { minutesSinceClaim: Math.round(elapsedMs / 6_000) / 10, senderKind: smsSenderKind(input.from) },
  });
  return true;
}
