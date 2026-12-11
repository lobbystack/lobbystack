import { NextResponse } from "next/server";

import { previewProspectDemo } from "@lobbystack/domain";
import { asApiResponse, readJson } from "@/lib/api-helpers";
import { browserCallAllowedForRequest } from "@/lib/browser-call-country";
import { createDomainContext } from "@/lib/domain-context";
import { requestBrandScope } from "@/lib/request-brand";

// A demo shows only on its own brand's domains, so another brand's token reads
// as invalid here. `browserCalls` says whether this browser may call the demo.
export async function POST(request: Request) {
  try {
    const body = await readJson(request);
    const token = typeof body === "object" && body !== null && !Array.isArray(body) && typeof (body as { token?: unknown }).token === "string" ? (body as { token: string }).token : "";
    const preview = await previewProspectDemo(createDomainContext(), token, requestBrandScope(request.headers));
    return NextResponse.json({ ...preview, browserCalls: browserCallAllowedForRequest(request, "prospect_demo").allowed }, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    return asApiResponse(error);
  }
}
