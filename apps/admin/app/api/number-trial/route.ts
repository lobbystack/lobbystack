import { NextResponse } from "next/server";

import { getNumberTrialState, publicRefusalCode, type NumberTrialState } from "@lobbystack/domain";
import { operatorRoute } from "@/lib/operator-request";
import { requestBrowserTimezone } from "@/lib/browser-timezone";
import { attachTrialDevice, requestTrialDeviceHash } from "@/lib/trial-device";
import { trustedClientCountry } from "@/lib/trusted-client-ip";

export const dynamic = "force-dynamic";

// The trial number's state, for the dashboard banner, Home and the setup
// guide. The request's country and the browser's time zone decide whether a
// trial is on offer.
// It also gives the browser its device cookie, which the trial checks read.
// A refusal shows as number_country_unavailable, whatever its reason.
export const GET = operatorRoute(async ({ request, userId, businessId, domain }) => {
  const trial: NumberTrialState = await getNumberTrialState(domain, { userId, businessId, ipCountry: trustedClientCountry(request), browserTimezone: requestBrowserTimezone(request), deviceHash: requestTrialDeviceHash(request) });
  const shown = trial.status === "none" && trial.refusal ? { status: "none" as const, refusal: publicRefusalCode(trial.refusal) ?? "number_country_unavailable" } : trial;
  return attachTrialDevice(request, NextResponse.json({ trial: shown }));
});
