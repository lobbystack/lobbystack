import { eq } from "drizzle-orm";

import { businesses, type DatabaseTransaction } from "@lobbystack/db";

/** Changes which setup guide steps are skipped, holding the business row. Null when the business is gone. */
export async function updateSetupGuideSkippedStepsInTransaction(tx: DatabaseTransaction, businessId: string, change: (current: string[]) => string[]): Promise<{ before: string[]; after: string[] } | null> {
  const current = (await tx.select({ skippedSteps: businesses.setupGuideSkippedSteps }).from(businesses).where(eq(businesses.id, businessId)).limit(1).for("update"))[0];
  if (!current) return null;
  const after = change(current.skippedSteps);
  if (after.length !== current.skippedSteps.length || after.some((step, index) => step !== current.skippedSteps[index])) {
    await tx.update(businesses).set({ setupGuideSkippedSteps: after, updatedAt: new Date() }).where(eq(businesses.id, businessId));
  }
  return { before: current.skippedSteps, after };
}
