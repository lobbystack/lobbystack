import { NextResponse } from "next/server";

import { getPartnerSetupGuide, setPartnerSetupStepsSkipped } from "@lobbystack/domain";
import { partnerRoute } from "@/lib/partner-request";
import { withStripeConnect } from "@/lib/stripe-connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The partner console's setup guide. Each step's progress comes from what the
// partner set up; only skips are saved, for the whole team. The partner
// operations check the actor's role themselves.

export const GET = partnerRoute(async ({ actor, domain }) => NextResponse.json(await getPartnerSetupGuide(withStripeConnect(domain), actor)));

/** Skips `{ stepIds, skipped: true }` or brings them back with `skipped: false`. */
export const PATCH = partnerRoute(async ({ actor, body, domain }) => NextResponse.json(await setPartnerSetupStepsSkipped(withStripeConnect(domain), actor, { stepIds: body.stepIds, skipped: body.skipped })));
