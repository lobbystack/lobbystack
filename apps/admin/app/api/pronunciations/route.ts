import { NextResponse } from "next/server";

import { loadPronunciationsInTransaction, PronunciationsInvalidError, readPronunciationsInput, replacePronunciationsInTransaction } from "@lobbystack/domain";
import { operatorRoute } from "@/lib/operator-request";

export const dynamic = "force-dynamic";

// The business's pronunciations, which every agent uses on calls. The editor
// sends the whole list on each add, edit or delete.

export const GET = operatorRoute(async ({ businessId, transaction }) => NextResponse.json({ pronunciations: await transaction(async (tx) => await loadPronunciationsInTransaction(tx, businessId)) }));

// A list that can't be saved answers which entry and why, so the editor can say so on the right field.
export const PUT = operatorRoute(async ({ businessId, body, transaction }) => {
  const pronunciations = readPronunciationsInput(body.pronunciations);
  try {
    const saved = await transaction(async (tx) => await replacePronunciationsInTransaction(tx, { businessId, pronunciations }), { minimumRole: "business_admin" });
    return NextResponse.json({ pronunciations: saved.pronunciations });
  } catch (error) {
    if (!(error instanceof PronunciationsInvalidError)) throw error;
    return NextResponse.json({ error: error.message, code: error.code, ...error.detail }, { status: 400 });
  }
});
