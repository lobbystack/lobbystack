import { eq } from "drizzle-orm";

import { businesses, enqueueOutbox, type DatabaseTransaction } from "@lobbystack/db";
import { normalizePronunciations, storedPronunciations, type Pronunciation, type PronunciationError } from "@lobbystack/shared";

const MESSAGES: Record<PronunciationError["problem"], string> = {
  empty: "Each entry needs a word and how to say it.",
  too_long: "That entry is too long.",
  duplicate: "That word is already on the list.",
  too_many: "The list can't take more words.",
};

/** A list the business can't save. The dashboard and the API name the entry from index and field. */
export class PronunciationsInvalidError extends Error {
  readonly status = 400;
  readonly code = "invalid_pronunciations";
  constructor(readonly detail: PronunciationError) {
    super(MESSAGES[detail.problem]);
    this.name = "PronunciationsInvalidError";
  }
}

/** The list a request sent: entries with a word and how to say it, both strings. Anything else is a 400. */
export function readPronunciationsInput(value: unknown): Pronunciation[] {
  if (!Array.isArray(value)) throw Object.assign(new Error("pronunciations must be a list."), { status: 400, code: "invalid_request" });
  return value.map((entry) => {
    const fields = typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : {};
    if (typeof fields.word !== "string" || typeof fields.sayAs !== "string") throw Object.assign(new Error("Each entry needs word and sayAs."), { status: 400, code: "invalid_request" });
    return { word: fields.word, sayAs: fields.sayAs };
  });
}

/** How every agent of the business says its words, in the order they were added. */
export async function loadPronunciationsInTransaction(tx: DatabaseTransaction, businessId: string): Promise<Pronunciation[]> {
  const [row] = await tx.select({ pronunciations: businesses.pronunciations }).from(businesses).where(eq(businesses.id, businessId)).limit(1);
  return storedPronunciations(row?.pronunciations);
}

/**
 * Replaces the whole list. Each field is tidied, and a list that can't be
 * saved throws PronunciationsInvalidError and changes nothing. The business
 * row is locked, so two saves can't interleave. Calls read the list from the
 * snapshot, which refreshes only when the list changed.
 */
export async function replacePronunciationsInTransaction(tx: DatabaseTransaction, input: { businessId: string; pronunciations: ReadonlyArray<Pronunciation> }): Promise<{ pronunciations: Pronunciation[]; changed: boolean }> {
  const normalized = normalizePronunciations(input.pronunciations);
  if (!normalized.ok) throw new PronunciationsInvalidError(normalized.error);
  const [row] = await tx.select({ pronunciations: businesses.pronunciations }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1).for("update");
  if (!row) throw Object.assign(new Error("Business not found."), { status: 404 });
  if (JSON.stringify(storedPronunciations(row.pronunciations)) === JSON.stringify(normalized.value)) return { pronunciations: normalized.value, changed: false };
  await tx.update(businesses).set({ pronunciations: normalized.value, updatedAt: new Date() }).where(eq(businesses.id, input.businessId));
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "business", aggregateId: input.businessId, dedupeKey: `business:${input.businessId}:pronunciations:${Date.now()}`, payload: { businessId: input.businessId, reason: "pronunciations_updated" } });
  return { pronunciations: normalized.value, changed: true };
}
