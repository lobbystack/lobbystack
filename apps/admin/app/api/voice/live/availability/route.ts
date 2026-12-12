import { NextResponse } from "next/server";

import { asApiResponse } from "@/lib/api-helpers";
import { browserCallAllowedForRequest, dashboardTestCallAllowed } from "@/lib/browser-call-country";
import { publicCallCorsHeaders } from "@/lib/live-web-call";
import { requireOperator } from "@/lib/operator-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store" };

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: { ...publicCallCorsHeaders(request.headers.get("origin")), ...NO_STORE } });
}

/**
 * Whether this browser may start a call: the landing site's demo, or with
 * `?businessId=`, the operator's test call for that business. The marketing
 * pages are cached at the edge, so they ask here instead of rendering the
 * answer. It answers `{ available }` and nothing about why.
 */
export async function GET(request: Request) {
  const cors = publicCallCorsHeaders(request.headers.get("origin"));
  try {
    const businessId = new URL(request.url).searchParams.get("businessId");
    if (!businessId) {
      const { allowed } = browserCallAllowedForRequest(request, "landing_demo");
      return NextResponse.json({ available: allowed }, { headers: { ...cors, ...NO_STORE } });
    }
    // The operator's own business, as the test call checks it.
    const operator = await requireOperator(request);
    return NextResponse.json({ available: await dashboardTestCallAllowed(request, operator.businessId) }, { headers: NO_STORE });
  } catch (error) {
    const response = asApiResponse(error);
    for (const [name, value] of Object.entries({ ...cors, ...NO_STORE })) response.headers.set(name, value);
    return response;
  }
}
