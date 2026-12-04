import { and, eq, sql } from "drizzle-orm";

import { enqueueOutbox, numberRegistrations, type DatabaseTransaction } from "@lobbystack/db";

/**
 * Starts the monthly charges of a number bought under the business's own
 * carrier registration, through app.start_registered_number_charge
 * (migration 0243): the price shown when the business sent its documents,
 * billed through the extra numbers add-on from now on, whether or not it's
 * the business's first number. Returns whether a charge started.
 */
export async function startRegisteredNumberChargeInTransaction(tx: DatabaseTransaction, input: { businessId: string; phoneNumberId: string }): Promise<boolean> {
  const result = await tx.execute<{ started: boolean }>(sql`select app.start_registered_number_charge(${input.businessId}::uuid, ${input.phoneNumberId}::uuid) as started`);
  return result.rows[0]?.started === true;
}

/**
 * A purchase under an approved registration failed, such as when the number
 * sold out: the registration gives up the claim and the worker picks another
 * number. Nothing happens for a claim that came from no registration.
 */
export async function releaseRegistrationClaimInTransaction(tx: DatabaseTransaction, input: { businessId: string; claimId: string }): Promise<void> {
  const [released] = await tx.update(numberRegistrations).set({ claimId: null, updatedAt: new Date() })
    .where(and(eq(numberRegistrations.businessId, input.businessId), eq(numberRegistrations.claimId, input.claimId), eq(numberRegistrations.status, "approved")))
    .returning({ id: numberRegistrations.id });
  if (released) await enqueueOutbox(tx, { topic: "numberRegistration.purchase", businessId: input.businessId, aggregateType: "number_registration", aggregateId: released.id, dedupeKey: `number-registration:${released.id}:purchase:${input.claimId}`, payload: { registrationId: released.id } });
}
