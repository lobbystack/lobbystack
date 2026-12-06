import { NextResponse } from "next/server";

import { orderOnboardingNumberClaim } from "@lobbystack/domain";
import { jsonError } from "@/lib/api-helpers";
import { operatorRoute } from "@/lib/operator-request";
import { assignedNumberProvider } from "@/lib/assigned-number-provider";
import { cityOrderContext, parseCityOrderSelection } from "@/lib/city-order-request";
import { getNumberClaimTokenSecret, requireNumberSearch } from "@/lib/telephony";
import { assertPhoneNumberSearchAllowed } from "@/lib/phone-number-search-limit";

// Orders a number in a city, for a country whose carrier names the number when it takes the order, and reserves the
// claim for it. The order is charged at once, so the plan, the onboarding step and any claim in flight are checked first.
export const POST = operatorRoute(async ({ request, userId, businessId, body: input, domain }) => {
  const body = input as { selection?: unknown; idempotencyKey?: unknown };
  const parsed = parseCityOrderSelection(body.selection);
  if ("error" in parsed) return jsonError(parsed.error, 400);
  requireNumberSearch();
  await assertPhoneNumberSearchAllowed({ userId, initial: false });
  const claimId = await orderOnboardingNumberClaim(domain, { userId, businessId, selection: parsed.selection, claimTokenSecret: getNumberClaimTokenSecret(), ...cityOrderContext(request, body.idempotencyKey) }, assignedNumberProvider());
  return NextResponse.json({ claimId }, { status: 202 });
});
