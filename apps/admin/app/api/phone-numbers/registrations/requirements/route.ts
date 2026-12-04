import { NextResponse } from "next/server";

import { assertNumberRegistrationCountry, isNumberRegistrationCountry } from "@lobbystack/domain";
import { asApiResponse, jsonError } from "@/lib/api-helpers";
import { requestBrowserTimezone } from "@/lib/browser-timezone";
import { registrarFor, registrationRequirements } from "@/lib/number-registrations";
import { requireOperator } from "@/lib/operator-request";
import { getTelephony } from "@/lib/telephony";
import { requestTrialDeviceHash } from "@/lib/trial-device";
import { trustedClientCountry } from "@/lib/trusted-client-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What the carrier asks a business for before it sells a number in the country, with the number's monthly price. */
export async function GET(request: Request) {
  try {
    const { userId, businessId, domain } = await requireOperator(request);
    const countryCode = (new URL(request.url).searchParams.get("countryCode") ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(countryCode)) throw jsonError("Pick a country.", 400, "country_invalid");
    if (!isNumberRegistrationCountry(countryCode)) throw jsonError("Phone numbers aren't available for this workspace in this country.", 409, "number_registration_unavailable");
    await assertNumberRegistrationCountry(domain, { userId, businessId, countryCode, ipCountry: trustedClientCountry(request), browserTimezone: requestBrowserTimezone(request), deviceHash: requestTrialDeviceHash(request) });
    const { carrier, kind } = registrarFor(countryCode);
    const [requirements, price] = await Promise.all([
      registrationRequirements(countryCode),
      getTelephony().carriers[carrier]?.inventory?.getPhoneNumberMonthlyPrice({ countryCode, kind }).catch(() => null) ?? null,
    ]);
    return NextResponse.json({ requirements, monthlyPriceCents: price?.monthlyCents ?? null });
  } catch (error) {
    return asApiResponse(error);
  }
}
