import { NextResponse } from "next/server";

import { assertNumberRegistrationCountry } from "@lobbystack/domain";
import { asApiResponse, jsonError } from "@/lib/api-helpers";
import { requestBrowserTimezone } from "@/lib/browser-timezone";
import { registrarFor, registrationRequirements } from "@/lib/number-registrations";
import { reportRefusal, requireOperator, type OperatorRequest } from "@/lib/operator-request";
import { getTelephony } from "@/lib/telephony";
import { requestTrialDeviceHash } from "@/lib/trial-device";
import { trustedClientCountry } from "@/lib/trusted-client-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What the carrier asks a business for before it sells a number in the country, with the number's monthly price. */
export async function GET(request: Request) {
  let operator: OperatorRequest | undefined;
  try {
    operator = await requireOperator(request);
    const { userId, businessId, domain } = operator;
    const countryCode = (new URL(request.url).searchParams.get("countryCode") ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(countryCode)) throw jsonError("Pick a country.", 400, "country_invalid");
    const access = await assertNumberRegistrationCountry(domain, { userId, businessId, countryCode, ipCountry: trustedClientCountry(request), browserTimezone: requestBrowserTimezone(request), deviceHash: requestTrialDeviceHash(request) });
    const { carrier, kind } = registrarFor(countryCode);
    // Partner businesses pay their partner rather than the host's per-number carrier price.
    const hidePrice = access?.partnerBusiness === true;
    const [requirements, price] = await Promise.all([
      registrationRequirements(countryCode),
      hidePrice ? null : getTelephony().carriers[carrier]?.inventory?.getPhoneNumberMonthlyPrice({ countryCode, kind }).catch(() => null) ?? null,
    ]);
    return NextResponse.json({ requirements, monthlyPriceCents: hidePrice ? null : price?.monthlyCents ?? null });
  } catch (error) {
    await reportRefusal(request, operator, error).catch(() => undefined);
    return asApiResponse(error);
  }
}
