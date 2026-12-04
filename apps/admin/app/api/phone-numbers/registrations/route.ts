import { NextResponse } from "next/server";

import { abandonNumberRegistration, assertNumberRegistrationCountry, beginNumberRegistration, isNumberRegistrationCountry, listNumberRegistrations, recordNumberRegistrationSubmitted } from "@lobbystack/domain";
import { isRegistrationInvalidError } from "@lobbystack/providers/telephony/numberRegistration";
import { asApiResponse, jsonError } from "@/lib/api-helpers";
import { requestBrowserTimezone } from "@/lib/browser-timezone";
import { maxSubmissionBytes, readSelection, readSubmission, registrarFor, registrationFieldsError, registrationRequirements, registrationStatusCallbackUrl } from "@/lib/number-registrations";
import { operatorRoute, requireOperator } from "@/lib/operator-request";
import { getTelephony } from "@/lib/telephony";
import { requestTrialDeviceHash } from "@/lib/trial-device";
import { trustedClientCountry } from "@/lib/trusted-client-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The business's registrations and where each review stands. */
export const GET = operatorRoute(async ({ userId, businessId, domain }) => {
  return NextResponse.json({ registrations: await listNumberRegistrations(domain, { userId, businessId }) });
});

/**
 * Submits a business's registration: the fields and files the carrier asks
 * for, as multipart form data. The files go from this request to the carrier
 * and are never stored. The country is the one the workspace's numbers are
 * locked to.
 */
export async function POST(request: Request) {
  try {
    const { userId, businessId, domain } = await requireOperator(request);
    const countryCode = (new URL(request.url).searchParams.get("countryCode") ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(countryCode)) throw jsonError("Pick a country.", 400, "country_invalid");
    if (!isNumberRegistrationCountry(countryCode)) throw jsonError("Phone numbers aren't available for this workspace in this country.", 409, "number_registration_unavailable");
    await assertNumberRegistrationCountry(domain, { userId, businessId, countryCode, ipCountry: trustedClientCountry(request), browserTimezone: requestBrowserTimezone(request), deviceHash: requestTrialDeviceHash(request) });
    const { carrier, registrar, kind } = registrarFor(countryCode);
    const requirements = await registrationRequirements(countryCode);
    if (Number(request.headers.get("content-length") ?? 0) > maxSubmissionBytes(requirements)) throw jsonError("The request body is too large.", 413, "body_too_large");
    const form = await request.formData().catch(() => { throw jsonError("Invalid registration.", 400, "invalid_request"); });
    const price = await getTelephony().carriers[carrier]?.inventory?.getPhoneNumberMonthlyPrice({ countryCode, kind }).catch(() => null);
    const { id } = await beginNumberRegistration(domain, { userId, businessId, countryCode, carrier, selection: readSelection(form.get("selection")), ...(price ? { monthlyPriceCents: price.monthlyCents } : {}), ipCountry: trustedClientCountry(request), browserTimezone: requestBrowserTimezone(request), deviceHash: requestTrialDeviceHash(request) });
    try {
      const submission = await readSubmission(form, requirements, { label: `LobbyStack ${id}`, ...(carrier === "twilio" ? { statusCallbackUrl: registrationStatusCallbackUrl({ businessId, registrationId: id }) } : {}) });
      const registration = await registrar.submit(submission);
      await recordNumberRegistrationSubmitted(domain, { userId, businessId, registrationId: id, registration });
    } catch (error) {
      await abandonNumberRegistration(domain, { userId, businessId, registrationId: id });
      if (isRegistrationInvalidError(error)) throw registrationFieldsError(422, "registration_invalid", error.flagged);
      throw error;
    }
    return NextResponse.json({ id, status: "in_review" }, { status: 201 });
  } catch (error) {
    return asApiResponse(error);
  }
}
