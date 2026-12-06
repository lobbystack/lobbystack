import type { DatabaseTransaction } from "@lobbystack/db";

import { postBusinessNotificationInTransaction, type PostBusinessNotificationInput } from "./businessNotifications";
import { queueOperatorAlertInTransaction, type OperatorAlertInput } from "./notifications";

/**
 * Tells the team about something the agent did, in the transaction where it
 * happened: a bell item, an email or text alert by each person's settings,
 * or both. Each producer calls this once, so an event's bell item and its
 * alert can't drift apart. Returns the alert's delivery ids.
 */
export async function notifyTeamInTransaction(tx: DatabaseTransaction, input: { businessId: string; bell?: Omit<PostBusinessNotificationInput, "businessId">; alert?: Omit<OperatorAlertInput, "businessId"> }): Promise<string[]> {
  if (input.bell) await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, ...input.bell });
  return input.alert ? await queueOperatorAlertInTransaction(tx, { businessId: input.businessId, ...input.alert }) : [];
}

/** Who the bell and alerts name for a caller: their name, else their phone or email, else nobody. */
export function callerLabel(...candidates: Array<string | null | undefined>): string {
  return candidates.map((value) => value?.trim() ?? "").find(Boolean) ?? "";
}

/** A time in the business's zone, for an English alert. */
export function alertTime(at: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(at);
  }
}
