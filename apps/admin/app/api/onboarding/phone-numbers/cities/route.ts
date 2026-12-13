import { NextResponse } from "next/server";

import { isNumberCountry } from "@lobbystack/domain";
import { soldNumberKind } from "@lobbystack/shared";
import { jsonError } from "@/lib/api-helpers";
import { enforceFixedWindow, fixedWindowLimit } from "@/lib/fixed-window-limit";
import { operatorRoute } from "@/lib/operator-request";
import { numberOrderCities } from "@/lib/number-cities";
import { numbersConfigured } from "@/lib/telephony";

export const dynamic = "force-dynamic";

// The cities a number can be ordered in, for a country whose carrier names the number when it takes the order.
// Other countries answer with none, and the picker lists numbers instead.
export const GET = operatorRoute(async ({ request, userId }) => {
  const country = new URL(request.url).searchParams.get("country")?.trim().toUpperCase() ?? "";
  if (!isNumberCountry(country)) return jsonError("country must be a country with phone numbers.", 400);
  const limit = await enforceFixedWindow([fixedWindowLimit("phone-number-cities", "list-10m", userId, 30, 600, "rate_limit_user")]);
  if (!limit.allowed) return jsonError(limit.status === 429 ? "Too many requests. Try again later." : "This isn't available right now. Try again later.", limit.status);
  if (!numbersConfigured()) return NextResponse.json({ cities: [] });
  return NextResponse.json({ cities: await numberOrderCities(country, soldNumberKind(country)) });
});
