import { NextResponse } from "next/server";

import { orderReplacementNumberClaim } from "@lobbystack/domain";
import { jsonError } from "@/lib/api-helpers";
import { operatorRoute } from "@/lib/operator-request";
import { assignedNumberProvider } from "@/lib/assigned-number-provider";
import { cityOrderContext, parseCityOrderSelection } from "@/lib/city-order-request";
import { getNumberClaimTokenSecret, requireNumberSearch } from "@/lib/telephony";
import { assertPhoneNumberSearchAllowed } from "@/lib/phone-number-search-limit";

// Gives a replacement number in a city, for a country whose carrier names the number when it takes the order. The
// order is charged at once, so the replacement's own checks run first. Without phoneNumberId, the newest number is replaced.
export const POST = operatorRoute(async ({ request, userId, businessId, body: input, domain }) => {
  const body = input as { selection?: unknown; idempotencyKey?: unknown; phoneNumberId?: unknown };
  if (body.phoneNumberId !== undefined && (typeof body.phoneNumberId !== "string" || !body.phoneNumberId)) return jsonError("phoneNumberId must be a phone number's id.", 400);
  const parsed = parseCityOrderSelection(body.selection);
  if ("error" in parsed) return jsonError(parsed.error, 400);
  requireNumberSearch();
  await assertPhoneNumberSearchAllowed({ userId, initial: false });
  const claimId = await orderReplacementNumberClaim(domain, { userId, businessId, selection: parsed.selection, claimTokenSecret: getNumberClaimTokenSecret(), ...(typeof body.phoneNumberId === "string" ? { phoneNumberId: body.phoneNumberId } : {}), ...cityOrderContext(request, body.idempotencyKey) }, assignedNumberProvider());
  return NextResponse.json({ claimId }, { status: 202 });
});
